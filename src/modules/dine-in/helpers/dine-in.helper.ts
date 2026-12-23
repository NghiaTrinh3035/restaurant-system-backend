import { BadRequestException } from '@nestjs/common';
import { InvoiceStatus, KitchenItemStatus, Prisma } from '@prisma/client';

/** Múi giờ vận hành của nhà hàng */
export const RESTAURANT_TIMEZONE = 'Asia/Ho_Chi_Minh';

export const ACTIVE_INVOICE_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.OPEN,
  InvoiceStatus.PAYMENT_PENDING,
];

export const OPEN_KITCHEN_ITEM_STATUSES: KitchenItemStatus[] = [
  KitchenItemStatus.QUEUED,
  KitchenItemStatus.PREPARING,
  KitchenItemStatus.READY,
];

/**
 * Đồng bộ trạng thái các món bếp còn dang dở khi hóa đơn bàn đóng lại:
 * - Hóa đơn đã thanh toán (PAID) -> đánh dấu SERVED để khớp doanh thu và rời hàng đợi bếp.
 * - Hóa đơn bị hủy (CANCELLED) -> đánh dấu CANCELLED để bếp dừng chế biến.
 */
export async function finalizeKitchenItemsForClosedInvoiceInTx(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  closedStatus: InvoiceStatus,
  closedAt: Date,
): Promise<void> {
  if (!tx.orderItem) return;

  const isCancelled = closedStatus === InvoiceStatus.CANCELLED;
  await tx.orderItem.updateMany({
    where: {
      batch: { invoiceId },
      status: { in: OPEN_KITCHEN_ITEM_STATUSES },
    },
    data: isCancelled
      ? {
          status: KitchenItemStatus.CANCELLED,
          cancelledReason: 'Hóa đơn bàn đã bị hủy',
        }
      : {
          status: KitchenItemStatus.SERVED,
          servedAt: closedAt,
        },
  });
}

export const ACTIVE_INVOICE_INCLUDE = {
  table: { select: { id: true, tableNumber: true, floor: true } },
  batches: {
    orderBy: { batchNumber: 'asc' as const },
    include: {
      table: { select: { id: true, tableNumber: true, floor: true } },
      items: {
        include: {
          menuItem: {
            select: { id: true, name: true, price: true, imageUrl: true },
          },
        },
        orderBy: { createdAt: 'asc' as const },
      },
    },
  },
  reservation: {
    select: {
      id: true,
      reservationCode: true,
      customerName: true,
      customerPhone: true,
      reservationTime: true,
      guestCount: true,
    },
  },
} satisfies Prisma.InvoiceInclude;

export const INVOICE_WITH_BATCHES_INCLUDE = {
  table: true,
  batches: {
    include: {
      items: {
        include: { menuItem: true },
      },
    },
  },
} satisfies Prisma.InvoiceInclude;

export const ORDER_BATCH_WITH_ITEMS_INCLUDE = {
  table: { select: { id: true, tableNumber: true, floor: true } },
  items: {
    include: {
      menuItem: { select: { id: true, name: true, imageUrl: true } },
    },
  },
} satisfies Prisma.OrderBatchInclude;

export const INVOICE_DETAIL_INCLUDE = {
  table: true,
  branch: true,
  batches: {
    orderBy: { batchNumber: 'asc' as const },
    include: {
      items: {
        include: { menuItem: true },
        orderBy: { createdAt: 'asc' as const },
      },
    },
  },
  reservation: true,
} satisfies Prisma.InvoiceInclude;

export function buildDineInOrderLines(
  requestedItems: Array<{ menuItemId: string; quantity: number; note?: string | null }>,
  branchMenuItems: Array<{
    menuItemId: string;
    priceOverride: unknown;
    menuItem: { name: string; price: unknown };
  }>,
) {
  const priceMap = new Map<string, { unitPrice: number; name: string }>();
  for (const bmi of branchMenuItems) {
    const price = bmi.priceOverride !== null ? Number(bmi.priceOverride) : Number(bmi.menuItem.price);
    priceMap.set(bmi.menuItemId, { unitPrice: price, name: bmi.menuItem.name });
  }

  let batchTotal = 0;
  const orderLines: {
    menuItemId: string;
    quantity: number;
    unitPrice: number;
    subtotal: number;
    note?: string | null;
  }[] = [];

  for (const item of requestedItems) {
    const itemInfo = priceMap.get(item.menuItemId);
    if (!itemInfo) {
      throw new BadRequestException(
        `Món ăn có ID ${item.menuItemId} không kinh doanh hoặc tạm hết hàng tại chi nhánh này.`,
      );
    }
    const lineSubtotal = itemInfo.unitPrice * item.quantity;
    batchTotal += lineSubtotal;
    orderLines.push({
      menuItemId: item.menuItemId,
      quantity: item.quantity,
      unitPrice: itemInfo.unitPrice,
      subtotal: lineSubtotal,
      note: item.note?.trim() || null,
    });
  }

  return { batchTotal, orderLines };
}

export function mapDineInMenuItems(
  branchMenuItems: Array<{
    menuItemId: string;
    priceOverride: unknown;
    menuItem: {
      name: string;
      description: string | null;
      price: unknown;
      originalPrice: unknown;
      imageUrl: string | null;
      isFeatured: boolean;
      preparationTime: number | null;
      category: unknown;
    };
  }>,
) {
  return branchMenuItems.map((bmi) => ({
    id: bmi.menuItemId,
    name: bmi.menuItem.name,
    description: bmi.menuItem.description,
    price: bmi.priceOverride !== null ? Number(bmi.priceOverride) : Number(bmi.menuItem.price),
    originalPrice: bmi.menuItem.originalPrice ? Number(bmi.menuItem.originalPrice) : null,
    imageUrl: bmi.menuItem.imageUrl,
    isFeatured: bmi.menuItem.isFeatured,
    preparationTime: bmi.menuItem.preparationTime,
    category: bmi.menuItem.category,
  }));
}

export function buildSeatedPreOrderItems(
  orders: Array<{
    menuItemId: string;
    quantity: number;
    unitPrice: unknown;
    note: string | null;
  }>,
) {
  let preOrderSubtotal = 0;
  const preOrderItems = orders.map((o) => {
    const price = Number(o.unitPrice);
    const subtotal = price * o.quantity;
    preOrderSubtotal += subtotal;
    return {
      menuItemId: o.menuItemId,
      quantity: o.quantity,
      unitPrice: price,
      subtotal,
      note: o.note || 'Món đặt trước khi giữ chỗ',
    };
  });
  return { preOrderSubtotal, preOrderItems };
}

/**
 * Sinh mã hóa đơn độc nhất theo ngày: INV-YYYYMMDD-XXXX
 */
export function generateInvoiceCode(dateStr?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: RESTAURANT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dateStr ? new Date(dateStr) : new Date());

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const cleanDate = `${get('year')}${get('month')}${get('day')}`;

  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let randomPart = '';
  for (let i = 0; i < 4; i++) {
    randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `INV-${cleanDate}-${randomPart}`;
}

export function toDateOnly(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

export function getLocalNow(date: Date = new Date()): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: RESTAURANT_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';

  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

