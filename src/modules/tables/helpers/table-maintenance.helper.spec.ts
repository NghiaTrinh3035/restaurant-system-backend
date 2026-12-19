import type { ConfigService } from '@nestjs/config';
import { PaymentStatus, ReservationStatus } from '@prisma/client';
import type Redis from 'ioredis';
import type { TablesGateway } from 'src/gateway/tables.gateway';
import type { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { TableLockService } from '../services/table-lock.service';
import {
  runCheckDirtyTableOverdues,
  runExpireUnpaidReservations,
} from './table-maintenance.helper';

describe('table-maintenance.helper', () => {
  it('expires unpaid reservation deposits, releases table locks, notifies user, and cancels orphans', async () => {
    const tx = {
      paymentTransaction: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
      paymentTransaction: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'pay-1',
            reservationId: 'res-1',
            reservation: {
              id: 'res-1',
              reservationCode: 'RES-001',
              userId: 'user-1',
              branchId: 'branch-1',
              status: ReservationStatus.AWAITING_PAYMENT,
              tableId: 't1',
              reservationDate: new Date('2026-12-25T00:00:00.000Z'),
              reservationTime: '18:00',
              reservationTables: [{ tableId: 't1' }],
            },
          },
        ]),
      },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const releaseSlotLocksByIds = jest.fn().mockResolvedValue([]);
    const notifyTablesReleased = jest.fn();
    const onReservationDepositExpired = jest.fn().mockResolvedValue(undefined);

    await runExpireUnpaidReservations({
      prisma: prisma as unknown as PrismaService,
      redisClient: {} as unknown as Redis,
      tablesGateway: { notifyTablesReleased } as unknown as TablesGateway,
      notificationsService: { onReservationDepositExpired } as unknown as NotificationsService,
      tableLockService: { releaseSlotLocksByIds } as unknown as TableLockService,
      configService: { get: jest.fn() } as unknown as ConfigService,
    });

    expect(tx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay-1', status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.EXPIRED },
    });
    expect(releaseSlotLocksByIds).toHaveBeenCalledWith('branch-1', ['t1'], '2026-12-25', '18:00');
    expect(notifyTablesReleased).toHaveBeenCalledTimes(1);
    expect(onReservationDepositExpired).toHaveBeenCalledTimes(1);
    expect(prisma.reservation.updateMany).toHaveBeenCalledTimes(1);
  });

  it('alerts staff once for overdue DIRTY tables and skips already alerted or recent ones', async () => {
    const nowMs = Date.now();
    const prisma = {
      restaurantTable: {
        findMany: jest.fn().mockResolvedValue([
          { id: 't-old', branchId: 'branch-1', tableNumber: 'B01' },
          { id: 't-alerted', branchId: 'branch-1', tableNumber: 'B02' },
          { id: 't-fresh', branchId: 'branch-1', tableNumber: 'B03' },
        ]),
      },
    };
    const redisClient = {
      hgetall: jest.fn().mockResolvedValue({
        't-old': String(nowMs - 20 * 60 * 1000),
        't-alerted': String(nowMs - 30 * 60 * 1000),
        't-fresh': String(nowMs - 2 * 60 * 1000),
      }),
      smembers: jest.fn().mockResolvedValue(['t-alerted']),
      sadd: jest.fn().mockResolvedValue(1),
      expire: jest.fn().mockResolvedValue(1),
    };
    const onTableDirtyOverdue = jest.fn().mockResolvedValue(undefined);

    await runCheckDirtyTableOverdues({
      prisma: prisma as unknown as PrismaService,
      redisClient: redisClient as unknown as Redis,
      notificationsService: { onTableDirtyOverdue } as unknown as NotificationsService,
      configService: { get: jest.fn().mockReturnValue(15) } as unknown as ConfigService,
    });

    expect(redisClient.sadd).toHaveBeenCalledWith('table:dirty-alerted:branch-1', 't-old');
    expect(onTableDirtyOverdue).toHaveBeenCalledTimes(1);
  });
});
