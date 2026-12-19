import {
  BadRequestException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import {
  PaymentStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
} from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import { DineInService } from 'src/modules/dine-in/services/dine-in.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { TablesService } from 'src/modules/tables/services/tables.service';
import { CreateReservationDto } from '../dto/create-reservation.dto';
import { UpdateReservationStatusDto } from '../dto/update-reservation-status.dto';
import { ReservationAvailabilityService } from '../services/reservation-availability.service';
import {
  RESERVATION_WITH_USER_INCLUDE,
  buildReservationConfirmedMailPayload,
} from './reservation-bill.helper';
import {
  MAX_RESERVATION_TABLES,
  getReservationTableIds,
  timeStringToMinutes,
} from './reservation.helper';

export interface SelectedBranchTable {
  id: string;
  tableNumber: string;
  tableTypeId: string;
  tableType: { capacity: number };
}

export type ReservationWithUserPayload = Prisma.ReservationGetPayload<{
  include: typeof RESERVATION_WITH_USER_INCLUDE;
}>;

export function extractRequestedTableIds(dto: {
  tableIds?: string[];
  tableId?: string;
}): string[] {
  const rawTableIds: string[] = [];
  if (dto.tableIds && dto.tableIds.length > 0) {
    rawTableIds.push(...dto.tableIds);
  } else if (dto.tableId) {
    rawTableIds.push(dto.tableId);
  }
  const uniqueIds = Array.from(new Set(rawTableIds));
  if (uniqueIds.length > MAX_RESERVATION_TABLES) {
    throw new BadRequestException(
      `Chỉ được chọn tối đa ${MAX_RESERVATION_TABLES} bàn cho một đơn đặt bàn.`,
    );
  }
  return uniqueIds;
}

export function extractAssignTableIds(dto: {
  tableIds?: string[];
  tableId?: string;
}): string[] | null {
  let requestedAssignIds: string[] | null = null;
  if (dto.tableIds && dto.tableIds.length > 0) {
    requestedAssignIds = Array.from(new Set(dto.tableIds));
  } else if (dto.tableId) {
    requestedAssignIds = [dto.tableId];
  }

  if (requestedAssignIds && requestedAssignIds.length > MAX_RESERVATION_TABLES) {
    throw new BadRequestException(
      `Chỉ được gán tối đa ${MAX_RESERVATION_TABLES} bàn cho một đơn đặt bàn.`,
    );
  }
  return requestedAssignIds;
}

export async function validateSelectedTablesForBooking(
  branchTables: SelectedBranchTable[],
  requestedTableIds: string[],
  dto: CreateReservationDto,
  user: ICurrentUser | undefined,
  tableLockService: TableLockService,
): Promise<SelectedBranchTable[]> {
  const selectedTables = requestedTableIds.map((tableId) => {
    const found = branchTables.find((t) => t.id === tableId);
    if (!found) {
      throw new BadRequestException('Bàn đã chọn không tồn tại hoặc đang tạm ngưng phục vụ.');
    }
    return found;
  });

  if (selectedTables.length === 0) {
    return selectedTables;
  }

  if (!user) {
    throw new UnauthorizedException('Vui lòng đăng nhập để đặt bàn theo vị trí đã chọn.');
  }

  const totalSelectedSeats = selectedTables.reduce((sum, t) => sum + t.tableType.capacity, 0);
  if (totalSelectedSeats < dto.guestCount) {
    throw new BadRequestException(
      `Tổng sức chứa các bàn đã chọn (${totalSelectedSeats} chỗ) chưa đủ cho ${dto.guestCount} khách.`,
    );
  }

  for (const table of selectedTables) {
    const slot = {
      branchId: dto.branchId,
      tableId: table.id,
      date: dto.reservationDate,
      time: dto.reservationTime,
    };
    if ((await tableLockService.getLockOwner(slot)) !== user.id) {
      throw new BadRequestException(
        `Thời gian giữ bàn ${table.tableNumber} đã hết hoặc bàn không còn được giữ cho bạn. Vui lòng quay lại chọn bàn.`,
      );
    }
  }

  return selectedTables;
}

export async function cancelStaleAwaitingReservationsInTx(
  tx: Prisma.TransactionClient,
  branchId: string,
  userId: string,
): Promise<void> {
  const staleAwaiting = await tx.reservation.findMany({
    where: {
      branchId,
      userId,
      status: ReservationStatus.AWAITING_PAYMENT,
    },
    select: { id: true },
  });
  if (staleAwaiting.length === 0) {
    return;
  }

  const staleIds = staleAwaiting.map((s) => s.id);
  await tx.reservation.updateMany({
    where: { id: { in: staleIds } },
    data: {
      status: ReservationStatus.CANCELLED,
      cancelledReason: 'Khách hàng tạo phiên đặt bàn mới.',
    },
  });
  await tx.paymentTransaction.updateMany({
    where: { reservationId: { in: staleIds }, status: PaymentStatus.PENDING },
    data: { status: PaymentStatus.EXPIRED },
  });
}

export async function validateAssignedTablesInTx(
  tx: Prisma.TransactionClient,
  availability: ReservationAvailabilityService,
  reservation: {
    id: string;
    branchId: string;
    reservationDate: Date;
    reservationTime: string;
    slotDurationMinutes: number;
  },
  requestedAssignIds: string[],
): Promise<void> {
  const validTables = await tx.restaurantTable.findMany({
    where: {
      id: { in: requestedAssignIds },
      branchId: reservation.branchId,
      isActive: true,
      status: { not: RestaurantTableStatus.MAINTENANCE },
    },
    select: { id: true, tableNumber: true },
  });
  if (validTables.length !== requestedAssignIds.length) {
    throw new BadRequestException(
      'Một hoặc nhiều bàn được chọn không hợp lệ, đang bảo trì hoặc không thuộc chi nhánh này.',
    );
  }

  const dateStr = reservation.reservationDate.toISOString().split('T')[0];
  const activeSlots = await availability.getActiveReservations(reservation.branchId, dateStr, tx);
  const overlapping = availability
    .filterOverlapping(
      activeSlots,
      timeStringToMinutes(reservation.reservationTime),
      reservation.slotDurationMinutes,
    )
    .filter((r) => r.id !== reservation.id);

  for (const table of validTables) {
    if (overlapping.some((r) => getReservationTableIds(r).includes(table.id))) {
      throw new BadRequestException(`Bàn ${table.tableNumber} đã có đơn trùng khung giờ này.`);
    }
  }
}

export interface ReservationStatusSideEffectDeps {
  notificationsService: NotificationsService;
  mailService: MailService;
  tablesService: TablesService;
  dineInService: DineInService;
  tablesGateway: TablesGateway;
  logger: Logger;
}

async function notifyStatusNotifications(
  deps: ReservationStatusSideEffectDeps,
  previousStatus: ReservationStatus,
  dto: UpdateReservationStatusDto,
  updated: ReservationWithUserPayload,
): Promise<void> {
  if (dto.status === ReservationStatus.CONFIRMED && previousStatus !== ReservationStatus.CONFIRMED) {
    deps.notificationsService.onReservationConfirmed(updated).catch((err) => {
      deps.logger.error(
        `[Notification] Gửi thông báo xác nhận đặt bàn cho khách thất bại (${updated.reservationCode}):`,
        err,
      );
    });

    const recipientEmail = updated.customerEmail || updated.user?.email;
    const emailAllowed = recipientEmail
      ? await deps.notificationsService.isEmailCategoryEnabled(updated.userId, 'reservation')
      : false;
    if (recipientEmail && emailAllowed) {
      deps.mailService
        .sendReservationConfirmedEmail(
          recipientEmail,
          buildReservationConfirmedMailPayload(updated),
        )
        .catch((err) => {
          deps.logger.error(`[Mail] Gửi email xác nhận đặt bàn thất bại cho ${recipientEmail}:`, err);
        });
    }
    return;
  }

  if (dto.status === ReservationStatus.CANCELLED) {
    deps.notificationsService
      .onReservationCancelledByStaff(updated, dto.note || 'Nhà hàng hủy đặt bàn')
      .catch((err) => {
        deps.logger.error(
          `[Notification] Gửi thông báo hủy đặt bàn cho khách thất bại (${updated.reservationCode}):`,
          err,
        );
      });
    return;
  }

  if (dto.status === ReservationStatus.NO_SHOW) {
    deps.notificationsService.onReservationNoShow(updated).catch((err) => {
      deps.logger.error(
        `[Notification] Gửi thông báo vắng mặt cho khách thất bại (${updated.reservationCode}):`,
        err,
      );
    });
  }
}

interface TableInvoiceSyncParams {
  status: ReservationStatus;
  branchId: string;
  customerName: string;
  reservationCode: string;
  reservationId: string;
  targetTableIds: string[];
  primaryTableId: string | null;
  user: ICurrentUser;
}

async function syncSeatedTablesAndInvoice(
  deps: ReservationStatusSideEffectDeps,
  params: TableInvoiceSyncParams,
): Promise<void> {
  if (params.targetTableIds.length === 0) return;

  try {
    await deps.tablesService.updateTablesStatusBatch(
      params.branchId,
      params.targetTableIds,
      { status: RestaurantTableStatus.OCCUPIED, note: `Khách ${params.customerName} đang dùng bữa` },
      params.user,
    );
  } catch {
    // Tiếp tục dù lỗi đồng bộ bàn hoặc socket
  }
  if (params.primaryTableId) {
    try {
      await deps.dineInService.ensureInvoiceForSeatedReservation(
        params.primaryTableId,
        params.reservationId,
      );
    } catch (err) {
      deps.logger.error(
        `[DineIn] Không thể mở hóa đơn khi nhận bàn cho ${params.reservationCode}:`,
        err,
      );
    }
  }
}

async function syncCompletedTablesAndInvoice(
  deps: ReservationStatusSideEffectDeps,
  params: TableInvoiceSyncParams,
): Promise<void> {
  try {
    await deps.dineInService.closeOrFinalizeReservationInvoices(params.reservationId, 'COMPLETED');
  } catch (err) {
    deps.logger.error(`[DineIn] Không thể chốt hóa đơn cho đơn ${params.reservationCode}:`, err);
  }
  if (params.targetTableIds.length === 0) return;

  try {
    await deps.tablesService.updateTablesStatusBatch(
      params.branchId,
      params.targetTableIds,
      {
        status: RestaurantTableStatus.DIRTY,
        note: `Khách vừa dùng bữa xong (${params.reservationCode})`,
      },
      params.user,
    );
  } catch {
    // Tiếp tục dù lỗi đồng bộ bàn hoặc socket
  }
}

async function syncCancelledTablesAndInvoice(
  deps: ReservationStatusSideEffectDeps,
  params: TableInvoiceSyncParams,
): Promise<void> {
  if (params.targetTableIds.length === 0) return;

  try {
    await deps.dineInService.closeOrFinalizeReservationInvoices(params.reservationId, 'CANCELLED');
  } catch (err) {
    deps.logger.error(`[DineIn] Không thể hủy hóa đơn cho đơn ${params.reservationCode}:`, err);
  }
  try {
    await deps.tablesService.updateTablesStatusBatch(
      params.branchId,
      params.targetTableIds,
      {
        status: RestaurantTableStatus.AVAILABLE,
        note: `Giải phóng bàn sau khi hủy đơn ${params.reservationCode}`,
      },
      params.user,
      RestaurantTableStatus.OCCUPIED,
    );
  } catch {
    // Tiếp tục dù lỗi đồng bộ bàn hoặc socket
  }
}

async function syncTablesAndInvoicesForStatus(
  deps: ReservationStatusSideEffectDeps,
  params: TableInvoiceSyncParams,
): Promise<void> {
  if (params.status === ReservationStatus.SEATED) {
    await syncSeatedTablesAndInvoice(deps, params);
    return;
  }
  if (params.status === ReservationStatus.COMPLETED) {
    await syncCompletedTablesAndInvoice(deps, params);
    return;
  }
  if (
    params.status === ReservationStatus.CANCELLED ||
    params.status === ReservationStatus.NO_SHOW
  ) {
    await syncCancelledTablesAndInvoice(deps, params);
  }
}

export async function dispatchReservationStatusSideEffects(
  deps: ReservationStatusSideEffectDeps,
  params: {
    previousStatus: ReservationStatus;
    branchId: string;
    customerName: string;
    reservationCode: string;
    dto: UpdateReservationStatusDto;
    updated: ReservationWithUserPayload;
    targetTableIds: string[];
    primaryTableId: string | null;
    user: ICurrentUser;
  },
): Promise<void> {
  await notifyStatusNotifications(deps, params.previousStatus, params.dto, params.updated);
  await syncTablesAndInvoicesForStatus(deps, {
    status: params.dto.status,
    branchId: params.branchId,
    customerName: params.customerName,
    reservationCode: params.reservationCode,
    reservationId: params.updated.id,
    targetTableIds: params.targetTableIds,
    primaryTableId: params.primaryTableId,
    user: params.user,
  });

  try {
    deps.tablesGateway.notifyReservationUpdated(params.branchId, params.updated);
  } catch {
    // Bỏ qua lỗi socket nếu có
  }
}
