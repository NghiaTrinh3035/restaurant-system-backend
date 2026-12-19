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
import {
  PaymentCallbackSideEffectDeps,
  PaymentTxWithTarget,
  applyPaymentDomainUpdatesInTx,
  dispatchPaymentCallbackSideEffects,
  resolveProviderCodePrefix,
  resolveTargetPaymentStatus,
} from './payment-callback.helper';

function makeTxRecord(overrides: Partial<PaymentTxWithTarget> = {}): PaymentTxWithTarget {
  return {
    id: 'tx-1',
    transactionCode: 'MM001',
    provider: PaymentProvider.MOMO,
    purpose: PaymentPurpose.RESERVATION_DEPOSIT,
    status: PaymentStatus.PENDING,
    amount: new Prisma.Decimal(200000),
    userId: 'user-1',
    pickupOrderId: null,
    reservationId: 'res-1',
    expiresAt: new Date(Date.now() + 60000),
    pickupOrder: null,
    reservation: {
      id: 'res-1',
      reservationCode: 'RES-001',
      branchId: 'branch-1',
      status: ReservationStatus.AWAITING_PAYMENT,
      tableId: 't1',
      userId: 'user-1',
      reservationDate: new Date('2026-12-25T00:00:00.000Z'),
      reservationTime: '18:00',
      reservationTables: [{ tableId: 't1' }],
    },
    ...overrides,
  };
}

describe('payment-callback.helper', () => {
  it('resolves provider prefixes and target payment statuses', () => {
    expect(resolveProviderCodePrefix(PaymentProvider.MOMO)).toBe('MM');
    expect(resolveProviderCodePrefix(PaymentProvider.SEPAY)).toBe('SP');
    expect(resolveProviderCodePrefix(PaymentProvider.CASH)).toBe('PAY');

    expect(resolveTargetPaymentStatus(true, true)).toBe(PaymentStatus.REFUNDED);
    expect(resolveTargetPaymentStatus(false, true)).toBe(PaymentStatus.SUCCESS);
    expect(resolveTargetPaymentStatus(false, false)).toBe(PaymentStatus.FAILED);
  });

  it('applies domain updates for pickup order, deposit success/failure, and settlement', async () => {
    const tx = {
      pickupOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      reservation: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      restaurantTable: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      invoice: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'inv-1',
            invoiceCode: 'INV-1',
            branchId: 'branch-1',
            tableId: 't1',
            subtotal: 300000,
            discountAmount: 0,
            batches: [{ items: [{ unitPrice: 300000, quantity: 1, subtotal: 300000 }] }],
          },
        ]),
        update: jest.fn().mockResolvedValue({
          id: 'inv-1',
          invoiceCode: 'INV-1',
          branchId: 'branch-1',
          tableId: 't1',
          finalAmount: 300000,
        }),
      },
    };

    await applyPaymentDomainUpdatesInTx(
      tx as unknown as Prisma.TransactionClient,
      makeTxRecord({
        purpose: PaymentPurpose.PICKUP_ORDER,
        pickupOrderId: 'pu-1',
        reservationId: null,
      }),
      true,
      [],
    );
    expect(tx.pickupOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'pu-1', status: PickupOrderStatus.PENDING },
      data: { status: PickupOrderStatus.CONFIRMED },
    });

    await applyPaymentDomainUpdatesInTx(
      tx as unknown as Prisma.TransactionClient,
      makeTxRecord({ purpose: PaymentPurpose.RESERVATION_DEPOSIT }),
      false,
      ['t1'],
    );
    expect(tx.reservation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'res-1', status: ReservationStatus.AWAITING_PAYMENT },
      }),
    );

    const closed = await applyPaymentDomainUpdatesInTx(
      tx as unknown as Prisma.TransactionClient,
      makeTxRecord({ purpose: PaymentPurpose.RESERVATION_SETTLEMENT }),
      true,
      ['t1'],
    );
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['t1'] } },
      data: { status: RestaurantTableStatus.DIRTY },
    });
    expect(closed).toHaveLength(1);
  });

  it('dispatches auto-refund side effects when IPN arrives after cancellation and releases locks', async () => {
    const releaseSlotLocksByIds = jest.fn().mockResolvedValue(undefined);
    const notifyTablesReleased = jest.fn();
    const onPaymentRefunded = jest.fn().mockResolvedValue(undefined);
    const notifyPaymentUpdated = jest.fn();

    const deps = {
      prisma: {
        pickupOrder: { findUnique: jest.fn().mockResolvedValue(null) },
        reservation: { findUnique: jest.fn().mockResolvedValue(null) },
      },
      tablesGateway: {
        notifyPaymentUpdated,
        notifyTablesReleased,
        notifyPickupOrderEvent: jest.fn(),
        notifyTablesReserved: jest.fn(),
        notifyReservationCreated: jest.fn(),
        notifyReservationUpdated: jest.fn(),
        notifyTableStatusChanged: jest.fn(),
        notifyTableInvoiceClosed: jest.fn(),
      },
      mailService: {
        sendReservationConfirmedEmail: jest.fn().mockResolvedValue(undefined),
        sendReservationInvoiceEmail: jest.fn().mockResolvedValue(undefined),
      },
      notificationsService: {
        onPickupOrderCreated: jest.fn().mockResolvedValue(undefined),
        onPickupOrderStatusChanged: jest.fn().mockResolvedValue(undefined),
        onPaymentFailed: jest.fn().mockResolvedValue(undefined),
        onPaymentRefunded,
        onReservationCreated: jest.fn().mockResolvedValue(undefined),
        onReservationConfirmed: jest.fn().mockResolvedValue(undefined),
        isEmailCategoryEnabled: jest.fn().mockResolvedValue(false),
      },
      tableLockService: {
        consumeSlotLocks: jest.fn().mockResolvedValue(undefined),
        releaseSlotLocksByIds,
      },
      logger: { error: jest.fn() } as unknown as Logger,
    } as unknown as PaymentCallbackSideEffectDeps;

    await dispatchPaymentCallbackSideEffects(deps, {
      txRecord: makeTxRecord(),
      targetStatus: PaymentStatus.REFUNDED,
      isSuccess: true,
      shouldAutoRefund: true,
      refundReason: 'Đơn đã hủy trước khi IPN về',
      wasAwaitingPayment: true,
      reservationTableIds: ['t1'],
      closedInvoices: [],
    });

    expect(notifyPaymentUpdated).toHaveBeenCalledTimes(1);
    expect(onPaymentRefunded).toHaveBeenCalledTimes(1);
    expect(releaseSlotLocksByIds).toHaveBeenCalledWith('branch-1', ['t1'], '2026-12-25', '18:00');
    expect(notifyTablesReleased).toHaveBeenCalledTimes(1);
  });

  it('dispatches confirmation and settlement side effects cleanly', async () => {
    const consumeSlotLocks = jest.fn().mockResolvedValue(undefined);
    const notifyReservationCreated = jest.fn();
    const notifyTableStatusChanged = jest.fn();
    const notifyTableInvoiceClosed = jest.fn();
    const sendReservationConfirmedEmail = jest.fn().mockResolvedValue(undefined);

    const deps = {
      prisma: {
        pickupOrder: { findUnique: jest.fn().mockResolvedValue(null) },
        reservation: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'res-1',
            reservationCode: 'RES-001',
            branchId: 'branch-1',
            userId: 'user-1',
            customerName: 'A',
            customerEmail: 'a@foodhub.vn',
            reservationDate: new Date('2026-12-25T00:00:00.000Z'),
            reservationTime: '18:00',
            guestCount: 4,
            orders: [],
            reservationTables: [],
            invoices: [],
            payments: [],
          }),
        },
      },
      tablesGateway: {
        notifyPaymentUpdated: jest.fn(),
        notifyTablesReleased: jest.fn(),
        notifyPickupOrderEvent: jest.fn(),
        notifyTablesReserved: jest.fn(),
        notifyReservationCreated,
        notifyReservationUpdated: jest.fn(),
        notifyTableStatusChanged,
        notifyTableInvoiceClosed,
      },
      mailService: {
        sendReservationConfirmedEmail,
        sendReservationInvoiceEmail: jest.fn().mockResolvedValue(undefined),
      },
      notificationsService: {
        onPickupOrderCreated: jest.fn().mockResolvedValue(undefined),
        onPickupOrderStatusChanged: jest.fn().mockResolvedValue(undefined),
        onPaymentFailed: jest.fn().mockResolvedValue(undefined),
        onPaymentRefunded: jest.fn().mockResolvedValue(undefined),
        onReservationCreated: jest.fn().mockResolvedValue(undefined),
        onReservationConfirmed: jest.fn().mockResolvedValue(undefined),
        isEmailCategoryEnabled: jest.fn().mockResolvedValue(true),
      },
      tableLockService: {
        consumeSlotLocks,
        releaseSlotLocksByIds: jest.fn().mockResolvedValue(undefined),
      },
      logger: { error: jest.fn() } as unknown as Logger,
    } as unknown as PaymentCallbackSideEffectDeps;

    await dispatchPaymentCallbackSideEffects(deps, {
      txRecord: makeTxRecord(),
      targetStatus: PaymentStatus.SUCCESS,
      isSuccess: true,
      shouldAutoRefund: false,
      refundReason: '',
      wasAwaitingPayment: true,
      reservationTableIds: ['t1'],
      closedInvoices: [],
    });
    expect(consumeSlotLocks).toHaveBeenCalledTimes(1);
    expect(notifyReservationCreated).toHaveBeenCalledTimes(1);
    expect(sendReservationConfirmedEmail).toHaveBeenCalledTimes(1);

    await dispatchPaymentCallbackSideEffects(deps, {
      txRecord: makeTxRecord({ purpose: PaymentPurpose.RESERVATION_SETTLEMENT }),
      targetStatus: PaymentStatus.SUCCESS,
      isSuccess: true,
      shouldAutoRefund: false,
      refundReason: '',
      wasAwaitingPayment: false,
      reservationTableIds: ['t1'],
      closedInvoices: [
        { id: 'inv-1', invoiceCode: 'INV-1', branchId: 'branch-1', tableId: 't1', finalAmount: 200000 },
      ],
    });
    expect(notifyTableStatusChanged).toHaveBeenCalledTimes(1);
    expect(notifyTableInvoiceClosed).toHaveBeenCalledTimes(1);
  });
});
