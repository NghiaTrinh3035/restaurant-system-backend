import {
  InvoiceStatus,
  KitchenItemStatus,
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  ReservationStatus,
} from '@prisma/client';
import {
  computeBatchesFoodTotal,
  computeReservationBillBreakdown,
  computeReservationDepositAmount,
} from './reservation-bill.helper';

describe('ReservationBillHelper (Deposit Deduction & Settlement)', () => {
  it('computes food total across kitchen batches while skipping cancelled items', () => {
    const total = computeBatchesFoodTotal([
      {
        batchNumber: 1,
        items: [
          {
            id: 'i1',
            menuItemId: 'm1',
            quantity: 2,
            unitPrice: 120000,
            subtotal: null,
            status: KitchenItemStatus.SERVED,
          },
          {
            id: 'i2',
            menuItemId: 'm2',
            quantity: 1,
            unitPrice: 90000,
            subtotal: 90000,
            status: KitchenItemStatus.CANCELLED,
          },
        ],
      },
      {
        batchNumber: 2,
        items: [
          {
            id: 'i3',
            menuItemId: 'm3',
            quantity: 1,
            unitPrice: 60000,
            subtotal: 60000,
            status: KitchenItemStatus.READY,
          },
        ],
      },
    ]);

    expect(total).toBe(300000);
  });

  it('deducts paid deposit & partial settlements from invoice food total cleanly', () => {
    const breakdown = computeReservationBillBreakdown({
      id: 'res-1',
      status: ReservationStatus.SEATED,
      invoices: [
        {
          id: 'inv-1',
          invoiceCode: 'INV-20261212-0001',
          discountAmount: 50000,
          status: InvoiceStatus.OPEN,
          batches: [
            {
              batchNumber: 1,
              items: [
                {
                  id: 'oi-1',
                  menuItemId: 'm-1',
                  quantity: 2,
                  unitPrice: 250000,
                  subtotal: 500000,
                  status: KitchenItemStatus.SERVED,
                  menuItem: { id: 'm-1', name: 'Lẩu Thái', imageUrl: null },
                },
              ],
            },
          ],
        },
      ],
      payments: [
        {
          id: 'p-1',
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          status: PaymentStatus.SUCCESS,
          amount: 150000,
        },
        {
          id: 'p-2',
          provider: PaymentProvider.SEPAY,
          purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
          status: PaymentStatus.PENDING,
          amount: 300000,
        },
      ],
    });

    expect(breakdown.activeInvoiceId).toBe('inv-1');
    expect(breakdown.totalFoodAmount).toBe(500000);
    expect(breakdown.discountAmount).toBe(50000);
    expect(breakdown.depositAmount).toBe(150000);
    expect(breakdown.settlementAmount).toBe(0);
    expect(breakdown.remainingAmount).toBe(300000);
    expect(breakdown.isSettled).toBe(false);
  });

  it('falls back to pre-ordered items before check-in and floors remainingAmount at 0', () => {
    const breakdown = computeReservationBillBreakdown({
      status: ReservationStatus.CONFIRMED,
      orders: [
        {
          id: 'ord-1',
          menuItemId: 'm-1',
          quantity: 2,
          unitPrice: 100000,
          menuItem: { name: 'Gỏi cuốn', imageUrl: null },
        },
      ],
      payments: [
        {
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          status: PaymentStatus.SUCCESS,
          amount: 250000,
        },
      ],
    });

    expect(breakdown.totalFoodAmount).toBe(200000);
    expect(breakdown.remainingAmount).toBe(0);
    expect(breakdown.isSettled).toBe(true);
  });

  it.each([
    [40500, 40500],
    [50000, 50000],
    [150000, 50000],
    [250000, 50000],
    [500000, 100000],
    [618000, 123000],
    [624900, 124000],
  ])('computes reservation deposit for pre-order total %i as %i', (total, expected) => {
    expect(computeReservationDepositAmount(total)).toBe(expected);
  });
});
