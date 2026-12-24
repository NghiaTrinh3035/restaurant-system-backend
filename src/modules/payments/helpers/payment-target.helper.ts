import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  PickupOrderStatus,
  ReservationStatus,
  Role,
} from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import type { MailService } from 'src/mail/mail.service';
import type { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  RESERVATION_BILL_INCLUDE,
  RESERVATION_INVOICES_BILL_INCLUDE,
  buildReservationInvoiceMailPayload,
  computeReservationBillBreakdown,
  computeReservationDepositAmount,
} from 'src/modules/reservations/helpers/reservation-bill.helper';
import { CreatePaymentDto } from '../dto/create-payment.dto';

export interface ResolvedPaymentTarget {
  amount: number;
  orderInfo: string;
  reservationId: string | null;
  pickupOrderId: string | null;
}

export function assertPaymentOwnership(
  ownerUserId: string | null,
  branchId: string | null,
  user?: ICurrentUser,
) {
  if (user?.role === Role.KITCHEN) {
    throw new ForbiddenException('Tài khoản bếp không có quyền thao tác giao dịch thanh toán.');
  }

  if (ownerUserId) {
    if (!user) {
      throw new UnauthorizedException('Vui lòng đăng nhập để thực hiện thao tác thanh toán cho đơn này.');
    }
    if (user.role === Role.USER && ownerUserId !== user.id) {
      throw new ForbiddenException('Bạn không có quyền truy cập giao dịch của đơn này.');
    }
  } else if (user && user.role === Role.USER) {
    throw new ForbiddenException('Bạn không có quyền truy cập giao dịch của đơn này.');
  }

  if (user && user.role === Role.STAFF) {
    if (!user.branchId || !branchId || branchId !== user.branchId) {
      throw new ForbiddenException('Bạn chỉ được phép thao tác giao dịch thuộc chi nhánh của mình.');
    }
  }
}

export const PAYMENT_PUBLIC_DETAILS_SELECT = {
  id: true,
  transactionCode: true,
  provider: true,
  purpose: true,
  status: true,
  amount: true,
  gatewayResponseCode: true,
  paidAt: true,
  expiresAt: true,
  reservationId: true,
  pickupOrderId: true,
} as const;

export const PAYMENT_HISTORY_SELECT = {
  id: true,
  transactionCode: true,
  provider: true,
  purpose: true,
  status: true,
  amount: true,
  gatewayTransId: true,
  gatewayResponseCode: true,
  paidAt: true,
  refundedAt: true,
  refundReason: true,
  expiresAt: true,
  createdAt: true,
} as const;

export const PAYMENT_WITH_TARGET_INCLUDE = {
  pickupOrder: { select: { id: true, orderCode: true, branchId: true, userId: true, status: true } },
  reservation: { select: { id: true, reservationCode: true, branchId: true, userId: true, status: true } },
} as const;

export function formatTransactionWithTarget(tx: {
  id: string;
  transactionCode: string;
  provider: unknown;
  purpose: unknown;
  status: unknown;
  amount: unknown;
  gatewayResponseCode: string | null;
  paidAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  pickupOrder: { id: string; orderCode: string; branchId: string; status: PickupOrderStatus } | null;
  reservation: { id: string; reservationCode: string; branchId: string; status: ReservationStatus } | null;
}) {
  return {
    id: tx.id,
    transactionCode: tx.transactionCode,
    provider: tx.provider,
    purpose: tx.purpose,
    status: tx.status,
    amount: Number(tx.amount),
    gatewayResponseCode: tx.gatewayResponseCode,
    paidAt: tx.paidAt,
    expiresAt: tx.expiresAt,
    createdAt: tx.createdAt,
    pickupOrder: tx.pickupOrder
      ? {
          id: tx.pickupOrder.id,
          orderCode: tx.pickupOrder.orderCode,
          branchId: tx.pickupOrder.branchId,
          status: tx.pickupOrder.status,
        }
      : null,
    reservation: tx.reservation
      ? {
          id: tx.reservation.id,
          reservationCode: tx.reservation.reservationCode,
          branchId: tx.reservation.branchId,
          status: tx.reservation.status,
        }
      : null,
  };
}

type PaymentPrismaClient = Pick<PrismaService, 'pickupOrder' | 'reservation'>;

export async function resolvePaymentTarget(
  prisma: PaymentPrismaClient,
  dto: CreatePaymentDto,
  user?: ICurrentUser,
): Promise<ResolvedPaymentTarget> {
  if (dto.purpose === PaymentPurpose.PICKUP_ORDER) {
    if (!dto.pickupOrderId || dto.reservationId) {
      throw new BadRequestException('Thanh toán đơn mang về yêu cầu pickupOrderId và không truyền reservationId.');
    }
    return resolvePickupOrderTarget(prisma, dto.pickupOrderId, user);
  }

  if (!dto.reservationId || dto.pickupOrderId) {
    throw new BadRequestException('Thanh toán đặt bàn yêu cầu reservationId và không truyền pickupOrderId.');
  }
  return resolveReservationTarget(prisma, dto.reservationId, dto.purpose, user);
}

async function resolvePickupOrderTarget(
  prisma: PaymentPrismaClient,
  pickupOrderId: string,
  user?: ICurrentUser,
): Promise<ResolvedPaymentTarget> {
  const order = await prisma.pickupOrder.findUnique({
    where: { id: pickupOrderId },
    include: {
      payments: {
        where: { purpose: PaymentPurpose.PICKUP_ORDER, status: PaymentStatus.SUCCESS },
        select: { id: true },
      },
    },
  });

  if (!order) {
    throw new NotFoundException('Không tìm thấy đơn hàng mang về.');
  }

  assertPaymentOwnership(order.userId, order.branchId, user);

  if (order.status === PickupOrderStatus.CANCELLED || order.status === PickupOrderStatus.COMPLETED) {
    throw new BadRequestException('Đơn hàng đã hoàn tất hoặc đã bị hủy, không thể tạo thanh toán.');
  }
  if (order.payments.length > 0) {
    throw new ConflictException('Đơn hàng này đã được thanh toán thành công.');
  }

  const amount = Number(order.totalAmount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestException('Tổng tiền đơn hàng không hợp lệ để thanh toán.');
  }

  return {
    amount,
    orderInfo: `Thanh toan don mang ve ${order.orderCode}`,
    pickupOrderId: order.id,
    reservationId: null,
  };
}

async function resolveReservationTarget(
  prisma: PaymentPrismaClient,
  reservationId: string,
  purpose: PaymentPurpose,
  user?: ICurrentUser,
): Promise<ResolvedPaymentTarget> {
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: {
      orders: { include: { menuItem: { select: { id: true, name: true, imageUrl: true } } } },
      invoices: RESERVATION_INVOICES_BILL_INCLUDE,
      payments: {
        where: { status: PaymentStatus.SUCCESS },
        select: { id: true, purpose: true, status: true, amount: true },
      },
    },
  });

  if (!reservation) {
    throw new NotFoundException('Không tìm thấy đơn đặt bàn.');
  }

  assertPaymentOwnership(reservation.userId, reservation.branchId, user);

  if (
    reservation.status === ReservationStatus.CANCELLED ||
    reservation.status === ReservationStatus.NO_SHOW
  ) {
    throw new BadRequestException('Đơn đặt bàn đã hủy hoặc quá hạn, không thể thanh toán.');
  }

  if (purpose === PaymentPurpose.RESERVATION_DEPOSIT) {
    const totalPreOrderAmount = reservation.orders.reduce(
      (sum, item) => sum + Number(item.unitPrice) * item.quantity,
      0,
    );
    if (reservation.status === ReservationStatus.COMPLETED) {
      throw new BadRequestException('Đơn đặt bàn đã kết thúc, không thể thanh toán đặt cọc.');
    }
    if (reservation.payments.some((p) => p.purpose === PaymentPurpose.RESERVATION_DEPOSIT)) {
      throw new ConflictException('Đơn đặt bàn này đã được thanh toán cọc trước đó.');
    }
    if (totalPreOrderAmount <= 0) {
      throw new BadRequestException('Đơn đặt bàn chưa có món đặt trước để thanh toán.');
    }
    return {
      amount: computeReservationDepositAmount(totalPreOrderAmount),
      orderInfo: `Thanh toan dat ban ${reservation.reservationCode}`,
      reservationId: reservation.id,
      pickupOrderId: null,
    };
  }

  const breakdown = computeReservationBillBreakdown(reservation);
  const hasSettlement = reservation.payments.some(
    (p) => p.purpose === PaymentPurpose.RESERVATION_SETTLEMENT,
  );
  if (hasSettlement && breakdown.remainingAmount <= 0) {
    throw new ConflictException('Hóa đơn đặt bàn này đã được quyết toán.');
  }

  if (breakdown.remainingAmount <= 0) {
    throw new BadRequestException('Hóa đơn không có số dư cần thanh toán.');
  }

  return {
    amount: breakdown.remainingAmount,
    orderInfo: `Quyet toan hoa don ${reservation.reservationCode}`,
    reservationId: reservation.id,
    pickupOrderId: null,
  };
}

export async function sendReservationSettlementInvoiceEmail(params: {
  prisma: PrismaService;
  mailService: MailService;
  notificationsService: NotificationsService;
  reservationId: string;
  transactionCode: string;
  provider: PaymentProvider;
  settlementAmount: number;
}): Promise<void> {
  const {
    prisma,
    mailService,
    notificationsService,
    reservationId,
    transactionCode,
    provider,
    settlementAmount,
  } = params;

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: RESERVATION_BILL_INCLUDE,
  });

  if (!reservation) return;
  const recipientEmail = reservation.customerEmail || reservation.user?.email;
  if (!recipientEmail) return;

  const emailAllowed = await notificationsService.isEmailCategoryEnabled(
    reservation.userId,
    'reservation',
  );
  if (!emailAllowed) return;

  const breakdown = computeReservationBillBreakdown(reservation);

  await mailService.sendReservationInvoiceEmail(
    recipientEmail,
    buildReservationInvoiceMailPayload({
      customerName: reservation.customerName,
      reservationCode: reservation.reservationCode,
      reservationDate: reservation.reservationDate,
      reservationTime: reservation.reservationTime,
      branch: reservation.branch,
      table: reservation.table,
      items: breakdown.items,
      totalFoodAmount: breakdown.totalFoodAmount,
      depositAmount: breakdown.depositAmount,
      settlementAmount,
      provider,
      transactionCode,
    }),
  );
}
