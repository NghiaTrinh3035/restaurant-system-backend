import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  InvoiceStatus,
  KitchenItemStatus,
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
  Role,
} from '@prisma/client';
import { ReservationBillingService } from './reservation-billing.service';
import { ReservationsService } from './reservations.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

const staffUser: ICurrentUser = {
  id: 'staff-1',
  email: 'staff@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-1',
};

const otherBranchStaff: ICurrentUser = {
  id: 'staff-2',
  email: 'staff2@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-2',
};

const kitchenUser: ICurrentUser = {
  id: 'kitchen-1',
  email: 'kitchen@foodhub.vn',
  role: Role.KITCHEN,
  branchId: 'branch-1',
};

const ownerUser: ICurrentUser = {
  id: 'user-1',
  email: 'user@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

function makeBillReservation(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    reservationCode: 'RES-BILL-001',
    branchId: 'branch-1',
    userId: 'user-1',
    status: ReservationStatus.SEATED,
    reservationDate: new Date('2026-12-21T00:00:00.000Z'),
    reservationTime: '18:00',
    slotDurationMinutes: 90,
    customerName: 'Nguyen Van A',
    customerPhone: '0901234567',
    customerEmail: 'user@foodhub.vn',
    tableId: 't1',
    branch: { id: 'branch-1', name: 'FoodHub Q1', phone: '0909', streetAddress: '123', address: '123' },
    table: { id: 't1', tableNumber: 'B01', floor: 1 },
    reservationTables: [{ tableId: 't1', table: { id: 't1', tableNumber: 'B01', floor: 1 } }],
    orders: [],
    invoices: [
      {
        id: 'inv-1',
        invoiceCode: 'INV-001',
        branchId: 'branch-1',
        tableId: 't1',
        discountAmount: 0,
        status: InvoiceStatus.OPEN,
        batches: [
          {
            batchNumber: 1,
            items: [
              {
                id: 'item-1',
                menuItemId: 'm1',
                quantity: 2,
                unitPrice: 200000,
                subtotal: 400000,
                status: KitchenItemStatus.SERVED,
                menuItem: { id: 'm1', name: 'Lẩu Hải Sản', imageUrl: null },
              },
            ],
          },
        ],
      },
    ],
    payments: [
      {
        id: 'p1',
        transactionCode: 'MM-DEP-1',
        provider: PaymentProvider.MOMO,
        purpose: PaymentPurpose.RESERVATION_DEPOSIT,
        status: PaymentStatus.SUCCESS,
        amount: 150000,
      },
    ],
    user: { id: 'user-1', fullName: 'Nguyen Van A', email: 'user@foodhub.vn', phone: '0901234567' },
    ...overrides,
  };
}

function createHarness() {
  const tx = {
    reservation: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
    paymentTransaction: {
      create: jest.fn().mockResolvedValue({ id: 'pay-cash' }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    restaurantTable: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
  };

  const prisma = {
    $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    reservation: { findFirst: jest.fn() },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    },
    orderItem: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const reservationsService = {
    getReservationById: jest.fn(),
  };
  const paymentsService = {
    createPayment: jest.fn().mockResolvedValue({ payUrl: 'https://momo.test/settle' }),
  };
  const tablesGateway = {
    notifyReservationUpdated: jest.fn(),
    notifyTableStatusChanged: jest.fn(),
    notifyTableInvoiceClosed: jest.fn(),
    notifyPaymentUpdated: jest.fn(),
    notifyTableBillUpdated: jest.fn(),
    notifyKitchenItemStatusChanged: jest.fn(),
  };
  const mailService = {
    sendReservationInvoiceEmail: jest.fn().mockResolvedValue(undefined),
  };

  const service = new ReservationBillingService(
    prisma as unknown as PrismaService,
    reservationsService as unknown as ReservationsService,
    paymentsService as unknown as PaymentsService,
    tablesGateway as unknown as TablesGateway,
    mailService as unknown as MailService,
  );

  return { service, prisma, tx, reservationsService, paymentsService, tablesGateway, mailService };
}

describe('ReservationBillingService', () => {
  it('enforces not found, role, owner and branch access on getReservationBill', async () => {
    const h = createHarness();
    h.prisma.reservation.findFirst.mockResolvedValueOnce(null);
    await expect(h.service.getReservationBill('missing', staffUser)).rejects.toThrow(
      NotFoundException,
    );

    h.prisma.reservation.findFirst.mockResolvedValue(makeBillReservation());
    await expect(h.service.getReservationBill('RES-BILL-001', kitchenUser)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      h.service.getReservationBill('RES-BILL-001', { ...ownerUser, id: 'other-user' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(h.service.getReservationBill('RES-BILL-001', otherBranchStaff)).rejects.toThrow(
      ForbiddenException,
    );

    const bill = await h.service.getReservationBill('11111111-1111-4111-8111-111111111111', staffUser);
    expect(bill.totalFoodAmount).toBe(400000);
    expect(bill.depositAmount).toBe(150000);
    expect(bill.remainingAmount).toBe(250000);
  });

  it('settles bill in cash after deducting deposit, marks table DIRTY, closes invoice and sends email', async () => {
    const h = createHarness();
    const record = makeBillReservation();
    const completed = makeBillReservation({
      status: ReservationStatus.COMPLETED,
      payments: [
        ...record.payments,
        {
          id: 'p2',
          provider: PaymentProvider.CASH,
          purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
          status: PaymentStatus.SUCCESS,
          amount: 250000,
        },
      ],
    });
    h.reservationsService.getReservationById.mockResolvedValue(record);
    h.prisma.reservation.findFirst
      .mockResolvedValueOnce(record)
      .mockResolvedValueOnce(completed);
    h.tx.reservation.findUnique.mockResolvedValue(record);
    h.tx.invoice.findMany.mockResolvedValue([record.invoices[0]]);
    h.tx.invoice.update.mockResolvedValue({
      id: 'inv-1',
      invoiceCode: 'INV-001',
      branchId: 'branch-1',
      tableId: 't1',
      finalAmount: 400000,
    });

    const result = await h.service.settleReservationBill(
      record.id,
      { paymentMethod: PaymentProvider.CASH },
      staffUser,
    );

    const createPaymentCall = h.tx.paymentTransaction.create.mock.calls[0] as [
      { data: { provider: PaymentProvider; purpose: PaymentPurpose; amount: number } },
    ];
    expect(createPaymentCall[0].data).toMatchObject({
      provider: PaymentProvider.CASH,
      purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
      amount: 250000,
    });
    expect(h.tx.restaurantTable.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['t1'] } },
      data: { status: RestaurantTableStatus.DIRTY },
    });
    expect(h.tablesGateway.notifyTableInvoiceClosed).toHaveBeenCalledTimes(1);
    expect(h.mailService.sendReservationInvoiceEmail).toHaveBeenCalledTimes(1);
    expect(result.isSettled).toBe(true);
    expect(result.remainingAmount).toBe(0);
  });

  it('handles deposit greater than bill total without creating a cash payment', async () => {
    const h = createHarness();
    const record = makeBillReservation({
      payments: [
        {
          id: 'p1',
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          status: PaymentStatus.SUCCESS,
          amount: 600000,
        },
      ],
    });
    h.reservationsService.getReservationById.mockResolvedValue(record);
    h.prisma.reservation.findFirst.mockResolvedValue(record);
    h.tx.reservation.findUnique.mockResolvedValue(record);

    const res = await h.service.settleReservationBill(
      record.id,
      { paymentMethod: PaymentProvider.CASH },
      staffUser,
    );

    expect(h.tx.paymentTransaction.create).not.toHaveBeenCalled();
    expect(res.remainingAmount).toBe(0);
    expect(res.isSettled).toBe(true);
  });

  it('rejects settling twice, non-active status, online settlement with zero balance, and P2034 conflicts', async () => {
    const h = createHarness();
    h.reservationsService.getReservationById.mockResolvedValueOnce(
      makeBillReservation({ status: ReservationStatus.COMPLETED }),
    );
    await expect(
      h.service.settleReservationBill('res-1', { paymentMethod: PaymentProvider.CASH }, staffUser),
    ).rejects.toThrow('quyết toán hoàn tất trước đó');

    h.reservationsService.getReservationById.mockResolvedValueOnce(
      makeBillReservation({ status: ReservationStatus.CANCELLED }),
    );
    await expect(
      h.service.settleReservationBill('res-1', { paymentMethod: PaymentProvider.CASH }, staffUser),
    ).rejects.toThrow(BadRequestException);

    const overpaid = makeBillReservation({
      payments: [
        {
          id: 'p1',
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          status: PaymentStatus.SUCCESS,
          amount: 500000,
        },
      ],
    });
    h.reservationsService.getReservationById.mockResolvedValueOnce(overpaid);
    h.prisma.reservation.findFirst.mockResolvedValueOnce(overpaid);
    await expect(
      h.service.settleReservationBill('res-1', { paymentMethod: PaymentProvider.MOMO }, staffUser),
    ).rejects.toThrow('không có số dư');

    const active = makeBillReservation();
    h.reservationsService.getReservationById.mockResolvedValueOnce(active);
    h.prisma.reservation.findFirst.mockResolvedValueOnce(active);
    h.prisma.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('conflict', {
        code: 'P2034',
        clientVersion: '6.19.3',
      }),
    );
    await expect(
      h.service.settleReservationBill('res-1', { paymentMethod: PaymentProvider.CASH }, staffUser),
    ).rejects.toThrow(ConflictException);
  });

  it('delegates online settlement to PaymentsService when remaining amount is positive', async () => {
    const h = createHarness();
    const record = makeBillReservation();
    h.reservationsService.getReservationById.mockResolvedValue(record);
    h.prisma.reservation.findFirst.mockResolvedValue(record);

    const res = await h.service.settleReservationBill(
      record.id,
      { paymentMethod: PaymentProvider.SEPAY },
      staffUser,
      '10.0.0.1',
    );

    expect(h.paymentsService.createPayment).toHaveBeenCalledWith(
      {
        provider: PaymentProvider.SEPAY,
        purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
        reservationId: record.id,
      },
      staffUser,
      '10.0.0.1',
    );
    expect(res).toEqual({ payUrl: 'https://momo.test/settle' });
  });

  it('blocks settling when unserved kitchen items remain unless cancelled or explicitly confirmed', async () => {
    const h = createHarness();
    const withQueuedAndServed = makeBillReservation({
      invoices: [
        {
          id: 'inv-1',
          invoiceCode: 'INV-001',
          branchId: 'branch-1',
          tableId: 't1',
          discountAmount: 0,
          status: InvoiceStatus.OPEN,
          batches: [
            {
              batchNumber: 1,
              items: [
                {
                  id: 'item-served',
                  menuItemId: 'm1',
                  quantity: 1,
                  unitPrice: 200000,
                  subtotal: 200000,
                  status: KitchenItemStatus.SERVED,
                  menuItem: { id: 'm1', name: 'Lẩu Hải Sản', imageUrl: null },
                },
                {
                  id: 'item-queued',
                  menuItemId: 'm2',
                  quantity: 1,
                  unitPrice: 100000,
                  subtotal: 100000,
                  status: KitchenItemStatus.QUEUED,
                  menuItem: { id: 'm2', name: 'Gỏi Cuốn', imageUrl: null },
                },
              ],
            },
          ],
        },
      ],
    });

    h.reservationsService.getReservationById.mockResolvedValue(withQueuedAndServed);
    h.prisma.reservation.findFirst.mockResolvedValueOnce(withQueuedAndServed);

    await expect(
      h.service.settleReservationBill(
        withQueuedAndServed.id,
        { paymentMethod: PaymentProvider.CASH },
        staffUser,
      ),
    ).rejects.toThrow('chưa phục vụ ra bàn');

    // cancelQueuedItems cancels QUEUED items, recalculates bill to 200k and settles cleanly
    const afterCancel = makeBillReservation({
      invoices: [
        {
          id: 'inv-1',
          invoiceCode: 'INV-001',
          branchId: 'branch-1',
          tableId: 't1',
          discountAmount: 0,
          status: InvoiceStatus.OPEN,
          batches: [
            {
              batchNumber: 1,
              items: [
                {
                  id: 'item-served',
                  menuItemId: 'm1',
                  quantity: 1,
                  unitPrice: 200000,
                  subtotal: 200000,
                  status: KitchenItemStatus.SERVED,
                  menuItem: { id: 'm1', name: 'Lẩu Hải Sản', imageUrl: null },
                },
                {
                  id: 'item-queued',
                  menuItemId: 'm2',
                  quantity: 1,
                  unitPrice: 100000,
                  subtotal: 100000,
                  status: KitchenItemStatus.CANCELLED,
                  menuItem: { id: 'm2', name: 'Gỏi Cuốn', imageUrl: null },
                },
              ],
            },
          ],
        },
      ],
    });

    h.prisma.reservation.findFirst
      .mockResolvedValueOnce(withQueuedAndServed)
      .mockResolvedValueOnce(afterCancel)
      .mockResolvedValueOnce({ ...afterCancel, status: ReservationStatus.COMPLETED });
    h.prisma.invoice.findMany.mockResolvedValueOnce([
      { id: 'inv-1', tableId: 't1', discountAmount: 0 },
    ]);
    h.prisma.invoice.findUnique.mockResolvedValueOnce(afterCancel.invoices[0]);
    h.prisma.invoice.update.mockResolvedValueOnce({
      id: 'inv-1',
      subtotal: 200000,
      finalAmount: 200000,
    });
    h.tx.reservation.findUnique.mockResolvedValueOnce(afterCancel);

    const settled = await h.service.settleReservationBill(
      withQueuedAndServed.id,
      { paymentMethod: PaymentProvider.CASH, cancelQueuedItems: true },
      staffUser,
    );

    const cancelCall = h.prisma.orderItem.updateMany.mock.calls[0] as [
      {
        where: { batch: { invoiceId: { in: string[] } }; status: KitchenItemStatus };
        data: { status: KitchenItemStatus };
      },
    ];
    expect(cancelCall[0].where).toEqual({
      batch: { invoiceId: { in: ['inv-1'] } },
      status: KitchenItemStatus.QUEUED,
    });
    expect(cancelCall[0].data.status).toBe(KitchenItemStatus.CANCELLED);
    const payCall = h.tx.paymentTransaction.create.mock.calls[0] as [
      { data: { amount: number } },
    ];
    expect(payCall[0].data.amount).toBe(50000);
    expect(settled.isSettled).toBe(true);
  });
});
