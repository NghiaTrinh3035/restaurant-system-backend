import type { ConfigService } from '@nestjs/config';
import {
  PaymentPurpose,
  PaymentStatus,
  ReservationStatus,
  RestaurantTableStatus,
} from '@prisma/client';
import type Redis from 'ioredis';
import type { TablesGateway } from 'src/gateway/tables.gateway';
import type { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { getReservationTableIds } from 'src/modules/reservations/helpers/reservation.helper';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { TableLockService } from '../services/table-lock.service';

const DEFAULT_TABLE_DIRTY_ALERT_MINUTES = 15;

export interface TableMaintenanceDeps {
  prisma: PrismaService;
  redisClient: Redis;
  tablesGateway?: TablesGateway;
  notificationsService: NotificationsService;
  tableLockService: TableLockService;
  configService: ConfigService;
}

// Hủy các giao dịch cọc và đơn AWAITING_PAYMENT quá hạn thanh toán, giải phóng khóa giữ bàn.
export async function runExpireUnpaidReservations(
  deps: TableMaintenanceDeps,
): Promise<void> {
  const {
    prisma,
    tablesGateway,
    notificationsService,
    tableLockService,
  } = deps;

  const now = new Date();
  const expiredPayments = await prisma.paymentTransaction.findMany({
    where: {
      status: PaymentStatus.PENDING,
      purpose: PaymentPurpose.RESERVATION_DEPOSIT,
      expiresAt: { lte: now },
      reservationId: { not: null },
    },
    include: {
      reservation: {
        select: {
          id: true,
          reservationCode: true,
          userId: true,
          branchId: true,
          status: true,
          tableId: true,
          reservationDate: true,
          reservationTime: true,
          reservationTables: { select: { tableId: true } },
        },
      },
    },
    orderBy: { expiresAt: 'asc' },
    take: 200,
  });

  for (const payment of expiredPayments) {
    await prisma.$transaction(async (tx) => {
      await tx.paymentTransaction.updateMany({
        where: { id: payment.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.EXPIRED },
      });
      if (payment.reservationId) {
        await tx.reservation.updateMany({
          where: {
            id: payment.reservationId,
            status: ReservationStatus.AWAITING_PAYMENT,
          },
          data: {
            status: ReservationStatus.CANCELLED,
            cancelledReason: 'Quá thời gian thanh toán tiền cọc.',
          },
        });
      }
    });

    if (
      payment.reservation &&
      payment.reservation.status === ReservationStatus.AWAITING_PAYMENT
    ) {
      const tableIds = getReservationTableIds(payment.reservation);
      if (tableIds.length > 0) {
        const dateStr = payment.reservation.reservationDate
          .toISOString()
          .slice(0, 10);
        await tableLockService.releaseSlotLocksByIds(
          payment.reservation.branchId,
          tableIds,
          dateStr,
          payment.reservation.reservationTime,
        );
        try {
          tablesGateway?.notifyTablesReleased({
            branchId: payment.reservation.branchId,
            tableIds,
            date: dateStr,
            time: payment.reservation.reservationTime,
          });
        } catch {
          // Bỏ qua lỗi socket
        }
      }

      if (payment.reservation.userId) {
        notificationsService
          .onReservationDepositExpired({
            userId: payment.reservation.userId,
            reservationId: payment.reservation.id,
            reservationCode: payment.reservation.reservationCode,
            branchId: payment.reservation.branchId,
          })
          .catch(() => {});
      }
    }
  }

  // Dọn các đơn AWAITING_PAYMENT mồ côi quá 20 phút chưa gắn giao dịch đang chờ
  const orphanCutoff = new Date(Date.now() - 20 * 60 * 1000);
  await prisma.reservation.updateMany({
    where: {
      status: ReservationStatus.AWAITING_PAYMENT,
      createdAt: { lte: orphanCutoff },
    },
    data: {
      status: ReservationStatus.CANCELLED,
      cancelledReason: 'Quá thời gian giữ chỗ chờ thanh toán.',
    },
  });
}

async function notifyBranchOverdueDirtyTables(
  deps: Pick<TableMaintenanceDeps, 'redisClient' | 'notificationsService'>,
  branchId: string,
  tables: Array<{ id: string; tableNumber: string }>,
  thresholdMs: number,
  nowMs: number,
): Promise<void> {
  const { redisClient, notificationsService } = deps;
  const dirtyMap = await redisClient.hgetall(`table:dirty-times:${branchId}`);
  const alertedSet = await redisClient.smembers(`table:dirty-alerted:${branchId}`);
  const alerted = new Set(alertedSet);

  for (const tbl of tables) {
    if (alerted.has(tbl.id)) continue;
    const sinceRaw = dirtyMap[tbl.id];
    const sinceMs = sinceRaw ? Number(sinceRaw) : 0;
    if (!sinceMs || nowMs - sinceMs < thresholdMs) continue;

    const added = await redisClient.sadd(`table:dirty-alerted:${branchId}`, tbl.id);
    await redisClient.expire(`table:dirty-alerted:${branchId}`, 86400);
    if (added === 1) {
      notificationsService
        .onTableDirtyOverdue({
          branchId,
          tableId: tbl.id,
          tableNumber: tbl.tableNumber,
          minutesDirty: Math.floor((nowMs - sinceMs) / 60000),
        })
        .catch(() => {});
    }
  }
}

// Cảnh báo cho Staff khi bàn ở trạng thái DIRTY quá lâu.
export async function runCheckDirtyTableOverdues(
  deps: Pick<
    TableMaintenanceDeps,
    'prisma' | 'redisClient' | 'notificationsService' | 'configService'
  >,
): Promise<void> {
  const { prisma, configService } = deps;

  const configuredMinutes = configService.get<number>('TABLE_DIRTY_ALERT_MINUTES');
  const thresholdMinutes =
    configuredMinutes !== undefined &&
    Number.isFinite(configuredMinutes) &&
    configuredMinutes > 0
      ? configuredMinutes
      : DEFAULT_TABLE_DIRTY_ALERT_MINUTES;
  const thresholdMs = thresholdMinutes * 60 * 1000;
  const nowMs = Date.now();

  const dirtyTables = await prisma.restaurantTable.findMany({
    where: {
      status: RestaurantTableStatus.DIRTY,
      isActive: true,
    },
    select: {
      id: true,
      branchId: true,
      tableNumber: true,
    },
    take: 200,
  });

  if (dirtyTables.length === 0) return;

  const branchIds = Array.from(new Set(dirtyTables.map((t) => t.branchId)));
  for (const branchId of branchIds) {
    const branchDirtyTables = dirtyTables.filter((t) => t.branchId === branchId);
    await notifyBranchOverdueDirtyTables(deps, branchId, branchDirtyTables, thresholdMs, nowMs);
  }
}
