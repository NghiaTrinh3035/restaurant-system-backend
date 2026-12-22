import { ForbiddenException } from '@nestjs/common';
import { PaymentStatus, PickupOrderStatus, Role } from '@prisma/client';
import { PickupOrdersService } from './pickup-orders.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

describe('PickupOrdersService (refactored helpers)', () => {
  const staffUser: ICurrentUser = {
    id: 'staff-1',
    email: 'staff@foodhub.vn',
    role: Role.STAFF,
    branchId: 'branch-1',
  };

  const customerUser: ICurrentUser = {
    id: 'user-1',
    email: 'user@foodhub.vn',
    role: Role.USER,
    branchId: null,
  };

  const baseOrder = {
    id: 'order-1',
    orderCode: 'PU-20261225-0001',
    branchId: 'branch-1',
    userId: 'user-1',
    customerName: 'Nguyễn Văn A',
    customerPhone: '0901234567',
    customerEmail: 'user@foodhub.vn',
    pickupDate: new Date('2026-12-25T00:00:00.000Z'),
    pickupTime: '18:00',
    totalAmount: 150000,
    specialNotes: null,
    status: PickupOrderStatus.CONFIRMED,
    branch: {
      id: 'branch-1',
      name: 'FoodHub Q1',
      phone: '0909123456',
      streetAddress: '123 Lê Lợi',
      address: '123 Lê Lợi, Q1',
    },
    items: [
      {
        quantity: 2,
        unitPrice: 75000,
        subtotal: 150000,
        note: null,
        menuItem: { name: 'Phở Bò' },
      },
    ],
    payments: [],
    user: { email: 'user@foodhub.vn', fullName: 'Nguyễn Văn A' },
  };

  const createService = () => {
    const tx = {
      pickupOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(baseOrder),
      },
      paymentTransaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'tx-cash-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const prisma = {
      pickupOrder: {
        findMany: jest.fn().mockResolvedValue([baseOrder]),
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue(baseOrder),
      },
      $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    };

    const gateway = {
      notifyPickupOrderEvent: jest.fn(),
    };

    const mailService = {
      sendPickupOrderPreparingEmail: jest.fn().mockResolvedValue(undefined),
      sendPickupOrderReadyEmail: jest.fn().mockResolvedValue(undefined),
    };

    const paymentsService = {
      markRefunded: jest.fn().mockResolvedValue(undefined),
    };

    const notificationsService = {
      isEmailCategoryEnabled: jest.fn().mockResolvedValue(true),
      onPickupOrderCancelledByCustomer: jest.fn().mockResolvedValue(undefined),
      onPickupOrderStatusChanged: jest.fn().mockResolvedValue(undefined),
    };

    const service = new PickupOrdersService(
      prisma as unknown as PrismaService,
      gateway as unknown as TablesGateway,
      mailService as unknown as MailService,
      paymentsService as unknown as PaymentsService,
      notificationsService as unknown as NotificationsService,
    );

    return { service, prisma, tx, gateway, mailService, paymentsService, notificationsService };
  };

  it('lists branch and personal pickup orders using shared paginated query', async () => {
    const { service, prisma } = createService();

    const staffRes = await service.getPickupOrders({ page: 1, limit: 10 }, staffUser);
    expect(staffRes.items).toHaveLength(1);
    expect(staffRes.meta.totalItems).toBe(1);
    expect(prisma.pickupOrder.findMany).toHaveBeenCalledTimes(1);

    const myRes = await service.getMyPickupOrders(customerUser, { page: 1, limit: 10 });
    expect(myRes.items[0].canCancel).toBe(true);
    expect(myRes.items[0].qrPayload).toContain('PU-20261225-0001');

    await expect(service.getPickupOrders({}, customerUser)).rejects.toThrow(ForbiddenException);
  });

  it('cancels pickup order and expires pending payments + marks refund in one transaction', async () => {
    const { service, tx, paymentsService } = createService();
    tx.pickupOrder.findUniqueOrThrow.mockResolvedValueOnce({
      ...baseOrder,
      status: PickupOrderStatus.CANCELLED,
    });

    const cancelled = await service.cancelPickupOrder('order-1', 'Đổi kế hoạch', customerUser);
    expect(cancelled.status).toBe(PickupOrderStatus.CANCELLED);
    expect(tx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { pickupOrderId: 'order-1', status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.EXPIRED },
    });
    expect(paymentsService.markRefunded).toHaveBeenCalledWith(
      { pickupOrderId: 'order-1' },
      'Đổi kế hoạch',
      tx,
    );
  });

  it('updates status to PREPARING, READY, and CANCELLED triggering email and refund helpers', async () => {
    const { service, tx, mailService, paymentsService } = createService();

    tx.pickupOrder.findUniqueOrThrow.mockResolvedValueOnce({
      ...baseOrder,
      status: PickupOrderStatus.PREPARING,
    });
    await service.updatePickupOrderStatus(
      'order-1',
      { status: PickupOrderStatus.PREPARING },
      staffUser,
    );
    expect(mailService.sendPickupOrderPreparingEmail).toHaveBeenCalledWith(
      'user@foodhub.vn',
      expect.objectContaining({
        orderCode: 'PU-20261225-0001',
        branchName: 'FoodHub Q1',
        pickupTime: '18:00',
      }),
    );

    tx.pickupOrder.findUniqueOrThrow.mockResolvedValueOnce({
      ...baseOrder,
      status: PickupOrderStatus.READY,
    });
    await service.updatePickupOrderStatus(
      'order-1',
      { status: PickupOrderStatus.READY },
      staffUser,
    );
    expect(mailService.sendPickupOrderReadyEmail).toHaveBeenCalledWith(
      'user@foodhub.vn',
      expect.objectContaining({
        orderCode: 'PU-20261225-0001',
        totalAmount: 150000,
      }),
    );

    tx.pickupOrder.findUniqueOrThrow.mockResolvedValueOnce({
      ...baseOrder,
      status: PickupOrderStatus.CANCELLED,
    });
    await service.updatePickupOrderStatus(
      'order-1',
      { status: PickupOrderStatus.CANCELLED, cancelledReason: 'Hết nguyên liệu' },
      staffUser,
    );
    expect(paymentsService.markRefunded).toHaveBeenCalledWith(
      { pickupOrderId: 'order-1' },
      'Hết nguyên liệu',
      tx,
    );
  });

  it('records a successful CASH transaction when staff confirms COD payment', async () => {
    const { service, tx, gateway } = createService();
    tx.pickupOrder.findUniqueOrThrow.mockResolvedValueOnce({
      ...baseOrder,
      payments: [{ id: 'tx-cash-1', provider: 'CASH', status: PaymentStatus.SUCCESS, amount: 150000 }],
    });

    const result = await service.confirmCashPayment('order-1', staffUser);

    expect(tx.paymentTransaction.create).toHaveBeenCalledTimes(1);
    const createCalls = tx.paymentTransaction.create.mock.calls as Array<
      [{ data: Record<string, unknown> }]
    >;
    expect(createCalls[0][0].data).toMatchObject({
      transactionCode: 'CASH-PU-20261225-0001',
      provider: 'CASH',
      purpose: 'PICKUP_ORDER',
      status: PaymentStatus.SUCCESS,
      amount: 150000,
      pickupOrderId: 'order-1',
    });
    expect(gateway.notifyPickupOrderEvent).toHaveBeenCalledWith(
      'pickupOrder:statusChanged',
      expect.anything(),
    );
    expect(result.payments).toHaveLength(1);
  });

  it('rejects duplicate cash confirmation when order is already paid', async () => {
    const { service, tx } = createService();
    tx.paymentTransaction.findFirst.mockResolvedValueOnce({ id: 'existing-paid-tx' });

    await expect(service.confirmCashPayment('order-1', staffUser)).rejects.toThrow(
      'Đơn hàng này đã được ghi nhận thanh toán trước đó.',
    );
  });
});
