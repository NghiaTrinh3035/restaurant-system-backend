import {
  InvoiceStatus,
  KitchenItemStatus,
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  Prisma,
  ReservationStatus,
} from '@prisma/client';
import { hasReservationStarted } from './reservation.helper';
import { buildReservationQrImageUrl, buildReservationQrPayload } from './reservation-qr.helper';
import { finalizeKitchenItemsForClosedInvoiceInTx } from 'src/modules/dine-in/helpers/dine-in.helper';

export const RESERVATION_MIN_DEPOSIT = 50_000;
export const RESERVATION_DEPOSIT_RATE = 0.2;

/**
 * Cọc = max(50.000đ, 20% tiền món làm tròn xuống hàng nghìn); đơn món ≤ 50.000đ cọc đủ tổng tiền món.
 */
export function computeReservationDepositAmount(totalPreOrderAmount: number): number {
  if (totalPreOrderAmount <= RESERVATION_MIN_DEPOSIT) {
    return totalPreOrderAmount;
  }
  const rateAmount = Math.floor((totalPreOrderAmount * RESERVATION_DEPOSIT_RATE) / 1000) * 1000;
  return Math.max(RESERVATION_MIN_DEPOSIT, rateAmount);
}

export const RESERVATION_FULL_INCLUDE = {
  branch: true,
  tableType: true,
  table: true,
  reservationTables: {
    include: { table: { include: { tableType: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
  orders: { include: { menuItem: true } },
} satisfies Prisma.ReservationInclude;

export const RESERVATION_WITH_USER_INCLUDE = {
  ...RESERVATION_FULL_INCLUDE,
  user: { select: { email: true, fullName: true } },
} satisfies Prisma.ReservationInclude;

export function enrichMyReservationItem<
  T extends {
    reservationCode: string;
    branchId: string;
    reservationDate: Date;
    reservationTime: string;
    customerPhone: string;
    customerName: string;
    status: ReservationStatus;
  },
>(
  r: T,
  editableStatuses: ReservationStatus[],
  qrConfig?: {
    secret: string;
    backendPublicUrl?: string;
    paymentCallbackBaseUrl?: string;
  },
) {
  const qrCheckInPayload = buildReservationQrPayload({
    reservationCode: r.reservationCode,
    branchId: r.branchId,
  });

  const qrImageUrl = qrConfig?.secret
    ? buildReservationQrImageUrl({
        reservationCode: r.reservationCode,
        secret: qrConfig.secret,
        backendPublicUrl: qrConfig.backendPublicUrl,
        paymentCallbackBaseUrl: qrConfig.paymentCallbackBaseUrl,
      })
    : null;

  const canCancel =
    editableStatuses.includes(r.status) &&
    !hasReservationStarted(r.reservationDate, r.reservationTime);

  return {
    ...r,
    qrCheckInPayload,
    qrImageUrl,
    canCancel,
  };
}

export const RESERVATION_PAYMENT_SUMMARY_SELECT = {
  id: true,
  transactionCode: true,
  provider: true,
  purpose: true,
  status: true,
  amount: true,
  paidAt: true,
  refundedAt: true,
  refundReason: true,
  createdAt: true,
} as const;

export const RESERVATION_INVOICES_BILL_INCLUDE = {
  where: { status: { not: InvoiceStatus.CANCELLED } },
  orderBy: { createdAt: 'desc' as const },
  take: 1,
  include: {
    batches: {
      orderBy: { batchNumber: 'asc' as const },
      include: {
        items: {
          include: {
            menuItem: { select: { id: true, name: true, imageUrl: true } },
          },
          orderBy: { createdAt: 'asc' as const },
        },
      },
    },
  },
} as const;

export const RESERVATION_LIST_INCLUDE = {
  branch: { select: { id: true, name: true, phone: true, streetAddress: true } },
  tableType: true,
  table: true,
  reservationTables: {
    include: { table: { include: { tableType: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
  orders: { include: { menuItem: true } },
  invoices: RESERVATION_INVOICES_BILL_INCLUDE,
  payments: {
    select: RESERVATION_PAYMENT_SUMMARY_SELECT,
    orderBy: { createdAt: 'desc' as const },
  },
} satisfies Prisma.ReservationInclude;

export const RESERVATION_BILL_INCLUDE = {
  branch: { select: { id: true, name: true, phone: true, streetAddress: true, address: true } },
  table: { select: { id: true, tableNumber: true, floor: true } },
  reservationTables: {
    include: { table: { select: { id: true, tableNumber: true, floor: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
  orders: {
    include: {
      menuItem: { select: { id: true, name: true, imageUrl: true } },
    },
  },
  invoices: RESERVATION_INVOICES_BILL_INCLUDE,
  payments: {
    orderBy: { createdAt: 'desc' as const },
    select: RESERVATION_PAYMENT_SUMMARY_SELECT,
  },
  user: { select: { id: true, fullName: true, email: true, phone: true } },
} satisfies Prisma.ReservationInclude;

export interface ReservationBillItem {
  id: string;
  menuItemId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  note: string | null;
  imageUrl: string | null;
  batchNumber?: number;
  status?: KitchenItemStatus;
}

interface BillOrderLike {
  id: string;
  menuItemId: string;
  quantity: number;
  unitPrice: unknown;
  note?: string | null;
  menuItem?: { name?: string | null; imageUrl?: string | null } | null;
}

interface BillInvoiceItemLike {
  id: string;
  menuItemId: string;
  quantity: number;
  unitPrice: unknown;
  subtotal?: unknown;
  status?: KitchenItemStatus;
  note?: string | null;
  menuItem?: { name?: string | null; imageUrl?: string | null } | null;
}

interface BillInvoiceBatchLike {
  batchNumber?: number;
  items?: BillInvoiceItemLike[];
}

export interface BillInvoiceLike {
  id?: string;
  invoiceCode?: string;
  discountAmount?: unknown;
  batches?: BillInvoiceBatchLike[];
}

interface BillPaymentLike {
  purpose: PaymentPurpose;
  status?: PaymentStatus;
  amount: unknown;
}

export interface BillReservationSource {
  id?: string;
  reservationCode?: string;
  status?: ReservationStatus;
  orders?: BillOrderLike[];
  invoices?: BillInvoiceLike[];
  payments?: BillPaymentLike[];
}

export function computeBatchesFoodTotal(batches: BillInvoiceBatchLike[] | undefined): number {
  if (!Array.isArray(batches) || batches.length === 0) {
    return 0;
  }

  let total = 0;
  for (const batch of batches) {
    for (const item of batch.items || []) {
      if (item.status === KitchenItemStatus.CANCELLED) {
        continue;
      }
      const unitPrice = Number(item.unitPrice);
      const itemSubtotal = item.subtotal != null ? Number(item.subtotal) : unitPrice * item.quantity;
      total += itemSubtotal;
    }
  }
  return total;
}

function summarizeUnservedBillItems(items: ReservationBillItem[]) {
  let queuedCount = 0;
  let preparingCount = 0;
  let readyCount = 0;
  for (const item of items) {
    if (item.status === KitchenItemStatus.QUEUED) queuedCount += 1;
    else if (item.status === KitchenItemStatus.PREPARING) preparingCount += 1;
    else if (item.status === KitchenItemStatus.READY) readyCount += 1;
  }
  return {
    queuedCount,
    preparingCount,
    readyCount,
    totalUnserved: queuedCount + preparingCount + readyCount,
  };
}

export function computeReservationBillBreakdown(reservation: BillReservationSource) {
  const latestInvoice = reservation.invoices?.[0] ?? null;
  const invoiceBatches = latestInvoice?.batches ?? [];
  const hasInvoiceBatches = Array.isArray(invoiceBatches) && invoiceBatches.length > 0;

  const items: ReservationBillItem[] = hasInvoiceBatches
    ? invoiceBatches.flatMap((batch) =>
        (batch.items || [])
          .filter((item) => item.status !== KitchenItemStatus.CANCELLED)
          .map((item) => {
            const unitPrice = Number(item.unitPrice);
            const subtotal =
              item.subtotal != null ? Number(item.subtotal) : unitPrice * item.quantity;
            return {
              id: item.id,
              menuItemId: item.menuItemId,
              name: item.menuItem?.name || 'Món ăn',
              quantity: item.quantity,
              unitPrice,
              subtotal,
              note: item.note || null,
              imageUrl: item.menuItem?.imageUrl || null,
              batchNumber: batch.batchNumber,
              status: item.status,
            };
          }),
      )
    : (reservation.orders || []).map((order) => {
        const unitPrice = Number(order.unitPrice);
        const subtotal = unitPrice * order.quantity;
        return {
          id: order.id,
          menuItemId: order.menuItemId,
          name: order.menuItem?.name || 'Món ăn',
          quantity: order.quantity,
          unitPrice,
          subtotal,
          note: order.note || null,
          imageUrl: order.menuItem?.imageUrl || null,
        };
      });

  const totalFoodAmount = items.reduce((sum, item) => sum + item.subtotal, 0);
  const discountAmount = Number(latestInvoice?.discountAmount || 0);

  const successPayments = (reservation.payments || []).filter(
    (payment) => !payment.status || payment.status === PaymentStatus.SUCCESS,
  );

  const depositAmount = successPayments
    .filter((payment) => payment.purpose === PaymentPurpose.RESERVATION_DEPOSIT)
    .reduce((sum, payment) => sum + Number(payment.amount), 0);

  const settlementAmount = successPayments
    .filter((payment) => payment.purpose === PaymentPurpose.RESERVATION_SETTLEMENT)
    .reduce((sum, payment) => sum + Number(payment.amount), 0);

  const remainingAmount = Math.max(
    0,
    totalFoodAmount - discountAmount - depositAmount - settlementAmount,
  );
  const isSettled = remainingAmount === 0 || reservation.status === ReservationStatus.COMPLETED;
  const unservedSummary = summarizeUnservedBillItems(items);

  return {
    activeInvoiceId: latestInvoice?.id || null,
    activeInvoiceCode: latestInvoice?.invoiceCode || null,
    items,
    unservedSummary,
    totalFoodAmount,
    discountAmount,
    depositAmount,
    settlementAmount,
    remainingAmount,
    isSettled,
  };
}

export function formatPaymentProviderLabel(provider: string): string {
  if (provider === PaymentProvider.MOMO) return 'Ví MoMo';
  if (provider === PaymentProvider.SEPAY) return 'Cổng SePay';
  return 'Tiền mặt tại quầy';
}

export function formatReservationTableNames(reservation: {
  table?: { tableNumber: string; floor: number } | null;
  reservationTables?: Array<{ table?: { tableNumber: string; floor: number } | null }>;
}): { tableName: string | null; floor: number | null } {
  const fromPivot = (reservation.reservationTables || [])
    .map((rt) => rt.table)
    .filter((t): t is { tableNumber: string; floor: number } => Boolean(t));

  if (fromPivot.length > 0) {
    return {
      tableName: fromPivot.map((t) => t.tableNumber).join(', '),
      floor: fromPivot[0].floor,
    };
  }
  if (reservation.table) {
    return {
      tableName: reservation.table.tableNumber,
      floor: reservation.table.floor,
    };
  }
  return { tableName: null, floor: null };
}

export function buildReservationConfirmedMailPayload(
  reservation: {
    branchId?: string | null;
    customerName: string;
    reservationCode: string;
    reservationDate: Date | string;
    reservationTime: string;
    guestCount: number;
    specialNotes?: string | null;
    qrImageUrl?: string | null;
    branch?: {
      id?: string | null;
      name?: string | null;
      address?: string | null;
      streetAddress?: string | null;
      phone?: string | null;
    } | null;
    table?: { tableNumber: string; floor: number } | null;
    reservationTables?: Array<{ table?: { tableNumber: string; floor: number } | null }>;
    orders?: Array<{
      quantity: number;
      unitPrice: unknown;
      menuItem?: { name?: string | null } | null;
    }>;
  },
  qrConfig?: {
    secret: string;
    backendPublicUrl?: string;
    paymentCallbackBaseUrl?: string;
  },
) {
  const dateStr =
    reservation.reservationDate instanceof Date
      ? reservation.reservationDate.toISOString().slice(0, 10)
      : String(reservation.reservationDate).slice(0, 10);
  const { tableName, floor } = formatReservationTableNames(reservation);
  let qrImageUrl: string | null = null;
  if (reservation.qrImageUrl !== undefined) {
    qrImageUrl = reservation.qrImageUrl;
  } else if (qrConfig?.secret) {
    qrImageUrl = buildReservationQrImageUrl({
      reservationCode: reservation.reservationCode,
      secret: qrConfig.secret,
      backendPublicUrl: qrConfig.backendPublicUrl,
      paymentCallbackBaseUrl: qrConfig.paymentCallbackBaseUrl,
    });
  }

  return {
    customerName: reservation.customerName,
    reservationCode: reservation.reservationCode,
    branchId: reservation.branchId || reservation.branch?.id || null,
    branchName: reservation.branch?.name || 'FoodHub Restaurant',
    branchAddress: reservation.branch?.address || reservation.branch?.streetAddress || null,
    branchPhone: reservation.branch?.phone || null,
    reservationDate: dateStr,
    reservationTime: reservation.reservationTime,
    guestCount: reservation.guestCount,
    tableName,
    floor,
    specialNotes: reservation.specialNotes || null,
    qrImageUrl,
    orders: (reservation.orders || []).map((o) => ({
      name: o.menuItem?.name || 'Món ăn',
      quantity: o.quantity,
      unitPrice: Number(o.unitPrice),
      subtotal: Number(o.unitPrice) * o.quantity,
    })),
  };
}

export interface ClosedInvoiceSummary {
  id: string;
  invoiceCode: string;
  branchId: string;
  tableId: string;
  finalAmount: number;
}

export async function recomputeInvoiceTotalsById(
  client: {
    invoice?: {
      findUnique: Prisma.TransactionClient['invoice']['findUnique'];
      update: Prisma.TransactionClient['invoice']['update'];
    };
  },
  invoiceId: string,
) {
  if (!client.invoice) return null;

  const invoice = await client.invoice.findUnique({
    where: { id: invoiceId },
    include: { batches: { include: { items: true } } },
  });
  if (!invoice) return null;

  const subtotal = computeBatchesFoodTotal(invoice.batches);
  const finalAmount = Math.max(0, subtotal - Number(invoice.discountAmount || 0));
  return client.invoice.update({
    where: { id: invoiceId },
    data: { subtotal, finalAmount },
  });
}

export async function closeReservationInvoicesInTx(
  tx: Prisma.TransactionClient,
  reservationId: string,
  paymentMethod: string,
  now: Date,
  overrideFoodTotal?: number,
): Promise<ClosedInvoiceSummary[]> {
  if (!tx.invoice) return [];

  const openInvoices = await tx.invoice.findMany({
    where: {
      reservationId,
      status: { in: [InvoiceStatus.OPEN, InvoiceStatus.PAYMENT_PENDING] },
    },
    include: { batches: { include: { items: true } } },
  });

  const closedInvoices: ClosedInvoiceSummary[] = [];
  for (const inv of openInvoices) {
    const hasBatches = Array.isArray(inv.batches) && inv.batches.length > 0;
    const nextStatus = hasBatches ? InvoiceStatus.PAID : InvoiceStatus.CANCELLED;
    let liveFoodTotal: number;
    if (overrideFoodTotal !== undefined) {
      liveFoodTotal = overrideFoodTotal;
    } else if (hasBatches) {
      liveFoodTotal = computeBatchesFoodTotal(inv.batches);
    } else {
      liveFoodTotal = Number(inv.subtotal);
    }
    const finalAmt = Math.max(0, liveFoodTotal - Number(inv.discountAmount || 0));

    const closedInv = await tx.invoice.update({
      where: { id: inv.id },
      data: {
        status: nextStatus,
        ...(hasBatches
          ? {
              subtotal: liveFoodTotal,
              finalAmount: finalAmt,
              paymentMethod,
            }
          : {}),
        closedAt: now,
      },
    });
    await finalizeKitchenItemsForClosedInvoiceInTx(tx, closedInv.id, nextStatus, now);
    closedInvoices.push({
      id: closedInv.id,
      invoiceCode: closedInv.invoiceCode,
      branchId: closedInv.branchId,
      tableId: closedInv.tableId,
      finalAmount: Number(closedInv.finalAmount),
    });
  }

  return closedInvoices;
}

export function buildReservationInvoiceMailPayload(params: {
  customerName: string;
  reservationCode: string;
  reservationDate: Date | string;
  reservationTime: string;
  branch?: {
    name?: string | null;
    streetAddress?: string | null;
    address?: string | null;
    phone?: string | null;
  } | null;
  table?: { tableNumber?: string | null; floor?: number | null } | null;
  items: ReservationBillItem[];
  totalFoodAmount: number;
  depositAmount: number;
  settlementAmount: number;
  provider: string;
  transactionCode: string;
}) {
  const dateStr =
    params.reservationDate instanceof Date
      ? params.reservationDate.toISOString().slice(0, 10)
      : String(params.reservationDate).slice(0, 10);

  return {
    customerName: params.customerName,
    reservationCode: params.reservationCode,
    branchName: params.branch?.name || 'FoodHub Restaurant',
    branchAddress: params.branch?.streetAddress || params.branch?.address || null,
    branchPhone: params.branch?.phone || null,
    reservationDate: dateStr,
    reservationTime: params.reservationTime,
    tableName: params.table?.tableNumber || null,
    floor: params.table?.floor ?? null,
    items: params.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      subtotal: item.subtotal,
    })),
    totalFoodAmount: params.totalFoodAmount,
    depositAmount: params.depositAmount,
    settlementAmount: params.settlementAmount,
    paymentMethod: formatPaymentProviderLabel(params.provider),
    transactionCode: params.transactionCode,
  };
}
