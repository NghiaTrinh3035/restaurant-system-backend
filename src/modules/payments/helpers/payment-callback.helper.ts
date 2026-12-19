import { Logger } from '@nestjs/common';
import {
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  PickupOrderStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
} from '@prisma/client';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import {
  ClosedInvoiceSummary,
  RESERVATION_LIST_INCLUDE,
  buildReservationConfirmedMailPayload,
  closeReservationInvoicesInTx,
} from 'src/modules/reservations/helpers/reservation-bill.helper';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { sendReservationSettlementInvoiceEmail } from './payment-target.helper';

export interface PaymentTxWithTarget {
  id: string;
  transactionCode: string;
  provider: PaymentProvider;
  purpose: PaymentPurpose;
  status: PaymentStatus;
  amount: Prisma.Decimal;
  userId: string | null;
  pickupOrderId: string | null;
  reservationId: string | null;
  expiresAt: Date;
  pickupOrder: {
    id: string;
    orderCode: string;
    branchId: string;
    status: PickupOrderStatus;
    userId: string | null;
  } | null;
  reservation: {
    id: string;
    reservationCode: string;
    branchId: string;
    status: ReservationStatus;
    tableId: string | null;
    userId: string | null;
    reservationDate: Date;
    reservationTime: string;
    reservationTables: Array<{ tableId: string }>;
  } | null;
}

export interface PaymentCallbackSideEffectDeps {
  prisma: PrismaService;
  tablesGateway: TablesGateway;
  mailService: MailService;
  notificationsService: NotificationsService;
  tableLockService: TableLockService;
  logger: Logger;
}

export function resolveProviderCodePrefix(provider: PaymentProvider): string {
  if (provider === PaymentProvider.MOMO) {
    return 'MM';
  }
  if (provider === PaymentProvider.SEPAY) {
    return 'SP';
  }
  return 'PAY';
}

export function resolveTargetPaymentStatus(
  shouldAutoRefund: boolean,
  isSuccess: boolean,
): PaymentStatus {
  if (shouldAutoRefund) {
    return PaymentStatus.REFUNDED;
  }
  return isSuccess ? PaymentStatus.SUCCESS : PaymentStatus.FAILED;
}

export async function applyPaymentDomainUpdatesInTx(
  tx: Prisma.TransactionClient,
  txRecord: PaymentTxWithTarget,
  isSuccess: boolean,
  reservationTableIds: string[],
): Promise<ClosedInvoiceSummary[]> {
  if (isSuccess && txRecord.purpose === PaymentPurpose.PICKUP_ORDER && txRecord.pickupOrderId) {
    await tx.pickupOrder.updateMany({
      where: { id: txRecord.pickupOrderId, status: PickupOrderStatus.PENDING },
      data: { status: PickupOrderStatus.CONFIRMED },
    });
  }

  if (txRecord.purpose === PaymentPurpose.RESERVATION_DEPOSIT && txRecord.reservationId) {
    if (isSuccess) {
      await tx.reservation.updateMany({
        where: {
          id: txRecord.reservationId,
          status: { in: [ReservationStatus.AWAITING_PAYMENT, ReservationStatus.PENDING] },
        },
        data: { status: ReservationStatus.CONFIRMED },
      });
    } else {
      await tx.reservation.updateMany({
        where: {
          id: txRecord.reservationId,
          status: ReservationStatus.AWAITING_PAYMENT,
        },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledReason: 'Thanh toán tiền cọc không thành công hoặc bị hủy.',
        },
      });
    }
  }

  if (
    !isSuccess ||
    txRecord.purpose !== PaymentPurpose.RESERVATION_SETTLEMENT ||
    !txRecord.reservationId
  ) {
    return [];
  }

  await tx.reservation.updateMany({
    where: {
      id: txRecord.reservationId,
      status: { in: [ReservationStatus.SEATED, ReservationStatus.CONFIRMED] },
    },
    data: { status: ReservationStatus.COMPLETED },
  });

  if (reservationTableIds.length > 0) {
    await tx.restaurantTable.updateMany({
      where: { id: { in: reservationTableIds } },
      data: { status: RestaurantTableStatus.DIRTY },
    });
  }

  return closeReservationInvoicesInTx(
    tx,
    txRecord.reservationId,
    txRecord.provider,
    new Date(),
  );
}

function notifyPickupOrderPaymentConfirmed(
  deps: PaymentCallbackSideEffectDeps,
  branchId: string,
  txRecord: PaymentTxWithTarget,
): void {
  if (!txRecord.pickupOrderId) return;

  deps.tablesGateway.notifyPickupOrderEvent?.('pickupOrder:statusChanged', {
    id: txRecord.pickupOrderId,
    branchId,
    userId: txRecord.pickupOrder?.userId ?? null,
    status: PickupOrderStatus.CONFIRMED,
  });

  deps.prisma.pickupOrder
    .findUnique({
      where: { id: txRecord.pickupOrderId },
      include: {
        branch: { select: { id: true, name: true } },
        items: { include: { menuItem: true } },
      },
    })
    .then((fullPickup) => {
      if (!fullPickup) return;
      return Promise.allSettled([
        deps.notificationsService.onPickupOrderCreated(fullPickup),
        deps.notificationsService.onPickupOrderStatusChanged(fullPickup, 'PENDING'),
      ]);
    })
    .catch(() => {});
}

function notifyPaymentFailureOrRefund(
  deps: PaymentCallbackSideEffectDeps,
  branchId: string,
  txRecord: PaymentTxWithTarget,
  isSuccess: boolean,
  shouldAutoRefund: boolean,
  refundReason: string,
): void {
  const targetUserId =
    txRecord.pickupOrder?.userId ?? txRecord.reservation?.userId ?? txRecord.userId;
  if (!targetUserId) return;

  const targetCode =
    txRecord.pickupOrder?.orderCode ?? txRecord.reservation?.reservationCode ?? null;
  const targetType = txRecord.pickupOrderId ? 'PICKUP' : 'RESERVATION';

  if (!isSuccess) {
    deps.notificationsService
      .onPaymentFailed({
        userId: targetUserId,
        branchId,
        transactionCode: txRecord.transactionCode,
        amount: Number(txRecord.amount),
        targetCode,
        targetType,
      })
      .catch(() => {});
  }

  if (shouldAutoRefund) {
    deps.notificationsService
      .onPaymentRefunded({
        userId: targetUserId,
        branchId,
        amount: Number(txRecord.amount),
        targetCode,
        targetType,
        reason: refundReason,
      })
      .catch(() => {});
  }
}

async function releaseDepositLocksIfFailed(
  deps: PaymentCallbackSideEffectDeps,
  branchId: string,
  txRecord: PaymentTxWithTarget,
  reservationTableIds: string[],
): Promise<void> {
  if (!txRecord.reservation || reservationTableIds.length === 0) {
    return;
  }
  const dateStr = txRecord.reservation.reservationDate.toISOString().slice(0, 10);
  await deps.tableLockService.releaseSlotLocksByIds(
    branchId,
    reservationTableIds,
    dateStr,
    txRecord.reservation.reservationTime,
  );
  deps.tablesGateway.notifyTablesReleased({
    branchId,
    tableIds: reservationTableIds,
    date: dateStr,
    time: txRecord.reservation.reservationTime,
  });
}

async function handleConfirmedReservationDepositSideEffects(
  deps: PaymentCallbackSideEffectDeps,
  branchId: string,
  txRecord: PaymentTxWithTarget,
  wasAwaitingPayment: boolean,
  reservationTableIds: string[],
): Promise<void> {
  if (!txRecord.reservationId || !txRecord.reservation) return;

  const dateStr = txRecord.reservation.reservationDate.toISOString().slice(0, 10);
  if (reservationTableIds.length > 0) {
    await deps.tableLockService.consumeSlotLocks(
      branchId,
      reservationTableIds,
      dateStr,
      txRecord.reservation.reservationTime,
      txRecord.reservation.userId,
    );
    deps.tablesGateway.notifyTablesReserved({
      branchId,
      tableIds: reservationTableIds,
      date: dateStr,
      time: txRecord.reservation.reservationTime,
    });
  }

  const confirmedRes = await deps.prisma.reservation.findUnique({
    where: { id: txRecord.reservationId },
    include: {
      ...RESERVATION_LIST_INCLUDE,
      branch: true,
      user: { select: { email: true, fullName: true } },
    },
  });
  if (!confirmedRes) return;

  if (wasAwaitingPayment) {
    deps.tablesGateway.notifyReservationCreated(branchId, confirmedRes);
    deps.notificationsService.onReservationCreated(confirmedRes).catch((err) => {
      deps.logger.error(
        `[Notification] Gửi cảnh báo đặt bàn có cọc cho nhân viên thất bại (${confirmedRes.reservationCode}):`,
        err,
      );
    });
  } else {
    deps.tablesGateway.notifyReservationUpdated?.(branchId, confirmedRes);
  }

  deps.notificationsService.onReservationConfirmed(confirmedRes).catch((err) => {
    deps.logger.error(
      `[Notification] Gửi thông báo xác nhận đặt bàn cho khách thất bại (${confirmedRes.reservationCode}):`,
      err,
    );
  });

  const recipientEmail = confirmedRes.customerEmail || confirmedRes.user?.email;
  if (!recipientEmail) return;

  const emailAllowed = await deps.notificationsService.isEmailCategoryEnabled(
    confirmedRes.userId,
    'reservation',
  );
  if (emailAllowed) {
    deps.mailService
      .sendReservationConfirmedEmail(
        recipientEmail,
        buildReservationConfirmedMailPayload(confirmedRes),
      )
      .catch((err) => {
        deps.logger.error(`[Mail] Gửi email xác nhận đặt bàn thất bại cho ${recipientEmail}:`, err);
      });
  }
}

function handleReservationSettlementSideEffects(
  deps: PaymentCallbackSideEffectDeps,
  branchId: string,
  txRecord: PaymentTxWithTarget,
  reservationTableIds: string[],
  closedInvoices: ClosedInvoiceSummary[],
): void {
  if (!txRecord.reservationId) return;

  for (const tableId of reservationTableIds) {
    deps.tablesGateway.notifyTableStatusChanged(branchId, {
      tableId,
      status: RestaurantTableStatus.DIRTY,
    });
  }

  for (const closedInv of closedInvoices) {
    deps.tablesGateway.notifyTableInvoiceClosed?.(closedInv.branchId, closedInv.tableId, {
      invoiceId: closedInv.id,
      invoiceCode: closedInv.invoiceCode,
      finalAmount: closedInv.finalAmount,
    });
  }

  sendReservationSettlementInvoiceEmail({
    prisma: deps.prisma,
    mailService: deps.mailService,
    notificationsService: deps.notificationsService,
    reservationId: txRecord.reservationId,
    transactionCode: txRecord.transactionCode,
    provider: txRecord.provider,
    settlementAmount: Number(txRecord.amount),
  }).catch((err) => {
    deps.logger.error('[Mail] Gửi email hóa đơn quyết toán thất bại:', err);
  });
}

export async function dispatchPaymentCallbackSideEffects(
  deps: PaymentCallbackSideEffectDeps,
  params: {
    txRecord: PaymentTxWithTarget;
    targetStatus: PaymentStatus;
    isSuccess: boolean;
    shouldAutoRefund: boolean;
    refundReason: string;
    wasAwaitingPayment: boolean;
    reservationTableIds: string[];
    closedInvoices: ClosedInvoiceSummary[];
  },
): Promise<void> {
  const {
    txRecord,
    targetStatus,
    isSuccess,
    shouldAutoRefund,
    refundReason,
    wasAwaitingPayment,
    reservationTableIds,
    closedInvoices,
  } = params;
  const branchId = txRecord.pickupOrder?.branchId ?? txRecord.reservation?.branchId;
  if (!branchId) return;

  try {
    deps.tablesGateway.notifyPaymentUpdated(branchId, {
      transactionCode: txRecord.transactionCode,
      provider: txRecord.provider,
      purpose: txRecord.purpose,
      status: targetStatus,
      amount: Number(txRecord.amount),
      pickupOrderId: txRecord.pickupOrderId,
      reservationId: txRecord.reservationId,
    });

    if (!shouldAutoRefund && isSuccess && txRecord.pickupOrderId) {
      notifyPickupOrderPaymentConfirmed(deps, branchId, txRecord);
    }

    notifyPaymentFailureOrRefund(deps, branchId, txRecord, isSuccess, shouldAutoRefund, refundReason);

    if (
      (!isSuccess || shouldAutoRefund) &&
      wasAwaitingPayment &&
      txRecord.purpose === PaymentPurpose.RESERVATION_DEPOSIT
    ) {
      await releaseDepositLocksIfFailed(deps, branchId, txRecord, reservationTableIds);
    }

    if (shouldAutoRefund || !isSuccess || !txRecord.reservationId) {
      return;
    }

    if (txRecord.purpose === PaymentPurpose.RESERVATION_DEPOSIT && txRecord.reservation) {
      await handleConfirmedReservationDepositSideEffects(
        deps,
        branchId,
        txRecord,
        wasAwaitingPayment,
        reservationTableIds,
      );
    } else {
      const nextStatus =
        txRecord.purpose === PaymentPurpose.RESERVATION_SETTLEMENT
          ? ReservationStatus.COMPLETED
          : ReservationStatus.CONFIRMED;
      deps.tablesGateway.notifyReservationUpdated?.(branchId, {
        id: txRecord.reservationId,
        status: nextStatus,
        userId: txRecord.reservation?.userId ?? null,
      });
    }

    if (txRecord.purpose === PaymentPurpose.RESERVATION_SETTLEMENT) {
      handleReservationSettlementSideEffects(
        deps,
        branchId,
        txRecord,
        reservationTableIds,
        closedInvoices,
      );
    }
  } catch {
    // Bỏ qua lỗi phát sóng WebSocket để không ảnh hưởng kết quả thanh toán đã lưu
  }
}
