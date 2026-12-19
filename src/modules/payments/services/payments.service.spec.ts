import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  PickupOrderStatus,
  Prisma,
  ReservationStatus,
  Role,
} from '@prisma/client';
import type Redis from 'ioredis';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { MailService } from 'src/mail/mail.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { MomoGatewayService } from './momo-gateway.service';
import { PaymentsService } from './payments.service';
import { SepayGatewayService } from './sepay-gateway.service';

const customerUser: ICurrentUser = {
  id: 'user-1',
  email: 'u@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

function makePendingTxRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tx-1',
    transactionCode: 'MM20261212001',
    provider: PaymentProvider.MOMO,
    purpose: PaymentPurpose.PICKUP_ORDER,
    status: PaymentStatus.PENDING,
    amount: new Prisma.Decimal(150000),
    userId: 'user-1',
    pickupOrderId: 'pickup-1',
    reservationId: null,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    createdAt: new Date(),
    paidAt: null,
    gatewayResponseCode: null,
    pickupOrder: {
      id: 'pickup-1',
      orderCode: 'PU-001',
      branchId: 'branch-1',
      status: PickupOrderStatus.PENDING,
      userId: 'user-1',
    },
    reservation: null,
    ...overrides,
  };
}

function createHarness() {
  const tx = {
    pickupOrder: {
      findUnique: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    reservation: {
      findUnique: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentTransaction: {
      create: jest.fn().mockResolvedValue({
        id: 'tx-1',
        transactionCode: 'MM20261212001',
        provider: PaymentProvider.MOMO,
        purpose: PaymentPurpose.PICKUP_ORDER,
        status: PaymentStatus.PENDING,
        amount: new Prisma.Decimal(150000),
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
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
    paymentTransaction: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    pickupOrder: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    reservation: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };

  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
    eval: jest.fn().mockResolvedValue(1),
  };

  const momoGateway = {
    createPayment: jest.fn().mockResolvedValue('https://momo.test/pay'),
    verifyCallback: jest.fn(),
  };

  const sepayGateway = {
    createPayment: jest.fn().mockResolvedValue('https://sepay.test/pay'),
    verifyIpn: jest.fn(),
    fetchOrderStatus: jest.fn(),
  };

  const tablesGateway = {
    notifyUser: jest.fn(),
    notifyPaymentUpdated: jest.fn(),
    notifyPickupOrderEvent: jest.fn(),
    notifyReservationCreated: jest.fn(),
    notifyReservationUpdated: jest.fn(),
    notifyTablesReserved: jest.fn(),
    notifyTablesReleased: jest.fn(),
    notifyTableStatusChanged: jest.fn(),
    notifyTableInvoiceClosed: jest.fn(),
  };

  const mailService = {
    sendMail: jest.fn(),
    sendReservationConfirmedEmail: jest.fn().mockResolvedValue(undefined),
    sendReservationInvoiceEmail: jest.fn().mockResolvedValue(undefined),
  };

  const notificationsService = {
    onPickupOrderCreated: jest.fn().mockResolvedValue(undefined),
    onPickupOrderStatusChanged: jest.fn().mockResolvedValue(undefined),
    onPaymentFailed: jest.fn().mockResolvedValue(undefined),
    onPaymentRefunded: jest.fn().mockResolvedValue(undefined),
    onReservationCreated: jest.fn().mockResolvedValue(undefined),
    onReservationConfirmed: jest.fn().mockResolvedValue(undefined),
    isEmailCategoryEnabled: jest.fn().mockResolvedValue(false),
  };

  const tableLockService = {
    consumeSlotLocks: jest.fn().mockResolvedValue(undefined),
    releaseSlotLocksByIds: jest.fn().mockResolvedValue(undefined),
  };

  const service = new PaymentsService(
    prisma as unknown as PrismaService,
    redis as unknown as Redis,
    momoGateway as unknown as MomoGatewayService,
    sepayGateway as unknown as SepayGatewayService,
    tablesGateway as unknown as TablesGateway,
    mailService as unknown as MailService,
    notificationsService as unknown as NotificationsService,
    tableLockService as unknown as TableLockService,
  );

  return {
    service,
    prisma,
    tx,
    redis,
    momoGateway,
    sepayGateway,
    tablesGateway,
    notificationsService,
    tableLockService,
  };
}

describe('PaymentsService', () => {
  describe('createPayment', () => {
    it('creates a MoMo payment transaction and saves payUrl', async () => {
      const h = createHarness();
      h.tx.pickupOrder.findUnique.mockResolvedValue({
        id: 'pickup-1',
        orderCode: 'PU-001',
        branchId: 'branch-1',
        userId: 'user-1',
        status: PickupOrderStatus.PENDING,
        totalAmount: new Prisma.Decimal(150000),
        payments: [],
      });
      h.prisma.paymentTransaction.update.mockResolvedValue({
        id: 'tx-1',
        transactionCode: 'MM20261212001',
        provider: PaymentProvider.MOMO,
        purpose: PaymentPurpose.PICKUP_ORDER,
        status: PaymentStatus.PENDING,
        amount: new Prisma.Decimal(150000),
        payUrl: 'https://momo.test/pay',
        expiresAt: new Date(),
        reservationId: null,
        pickupOrderId: 'pickup-1',
      });

      const res = await h.service.createPayment(
        {
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.PICKUP_ORDER,
          pickupOrderId: 'pickup-1',
        },
        customerUser,
        '::ffff:127.0.0.1',
      );

      expect(res.amount).toBe(150000);
      expect(res.payUrl).toBe('https://momo.test/pay');
      expect(h.momoGateway.createPayment).toHaveBeenCalledTimes(1);
    });

    it('creates a SePay payment transaction and marks FAILED if gateway throws', async () => {
      const h = createHarness();
      h.tx.pickupOrder.findUnique.mockResolvedValue({
        id: 'pickup-1',
        orderCode: 'PU-001',
        branchId: 'branch-1',
        userId: 'user-1',
        status: PickupOrderStatus.PENDING,
        totalAmount: new Prisma.Decimal(200000),
        payments: [],
      });
      h.sepayGateway.createPayment.mockRejectedValueOnce(new Error('Gateway timeout'));

      await expect(
        h.service.createPayment(
          {
            provider: PaymentProvider.SEPAY,
            purpose: PaymentPurpose.PICKUP_ORDER,
            pickupOrderId: 'pickup-1',
          },
          customerUser,
        ),
      ).rejects.toThrow('Gateway timeout');

      expect(h.prisma.paymentTransaction.update).toHaveBeenCalledWith({
        where: { id: 'tx-1' },
        data: {
          status: PaymentStatus.FAILED,
          gatewayResponseCode: 'GATEWAY_CREATE_ERROR',
        },
      });
    });

    it('maps Prisma P2034 to ConflictException on concurrent createPayment', async () => {
      const h = createHarness();
      h.prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('conflict', {
          code: 'P2034',
          clientVersion: '6.19.3',
        }),
      );

      await expect(
        h.service.createPayment(
          {
            provider: PaymentProvider.MOMO,
            purpose: PaymentPurpose.PICKUP_ORDER,
            pickupOrderId: 'pickup-1',
          },
          customerUser,
        ),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('handleMomoIpn and handleSepayIpn', () => {
    it('rejects MoMo IPN when HMAC signature verification fails without touching DB', async () => {
      const h = createHarness();
      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: false,
        transactionCode: 'MM20261212001',
      });

      const res = await h.service.handleMomoIpn({ orderId: 'MM20261212001' });
      expect(res).toEqual({ accepted: false, reason: 'INVALID_SIGNATURE' });
      expect(h.prisma.paymentTransaction.findUnique).not.toHaveBeenCalled();
    });

    it('rejects SePay IPN when secret header is invalid without touching DB', async () => {
      const h = createHarness();
      h.sepayGateway.verifyIpn.mockReturnValue({
        isValidSecret: false,
        transactionCode: 'SP20261212001',
      });

      const res = await h.service.handleSepayIpn(
        {},
        {
          notification_type: 'ORDER_PAID',
          order: { order_invoice_number: 'SP20261212001' },
        },
      );
      expect(res).toEqual({ accepted: false, reason: 'INVALID_SECRET_KEY' });
      expect(h.prisma.paymentTransaction.findUnique).not.toHaveBeenCalled();
    });

    it('rejects IPN when transaction is missing or amount mismatches DB', async () => {
      const h = createHarness();
      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: true,
        isSuccess: true,
        transactionCode: 'MM-MISSING',
        amount: 150000,
        gatewayTransId: 'gw-1',
        responseCode: '0',
      });
      h.prisma.paymentTransaction.findUnique.mockResolvedValueOnce(null);
      expect(await h.service.handleMomoIpn({ orderId: 'MM-MISSING' })).toEqual({
        accepted: false,
        reason: 'NOT_FOUND',
      });

      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: true,
        isSuccess: true,
        transactionCode: 'MM20261212001',
        amount: 1000,
        gatewayTransId: 'gw-1',
        responseCode: '0',
      });
      h.prisma.paymentTransaction.findUnique.mockResolvedValueOnce(makePendingTxRecord());
      expect(await h.service.handleMomoIpn({ orderId: 'MM20261212001' })).toEqual({
        accepted: false,
        reason: 'AMOUNT_MISMATCH',
      });
    });

    it('handles duplicate/idempotent IPN without updating DB twice', async () => {
      const h = createHarness();
      h.sepayGateway.verifyIpn.mockReturnValue({
        isValidSecret: true,
        isSuccess: true,
        transactionCode: 'SP20261212001',
        amount: 150000,
        gatewayTransId: 'gw-dup',
        responseCode: 'CAPTURED',
      });
      h.prisma.paymentTransaction.findUnique.mockResolvedValueOnce(
        makePendingTxRecord({ status: PaymentStatus.SUCCESS, transactionCode: 'SP20261212001' }),
      );

      const res = await h.service.handleSepayIpn(
        { 'x-secret-key': 'ok' },
        { notification_type: 'ORDER_PAID' },
      );
      expect(res).toEqual({ accepted: true });
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
    });

    it('processes valid MoMo IPN and auto-refunds if target order was already cancelled', async () => {
      const h = createHarness();
      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: true,
        isSuccess: true,
        transactionCode: 'MM20261212001',
        amount: 150000,
        gatewayTransId: 'gw-123',
        responseCode: '0',
      });
      h.prisma.paymentTransaction.findUnique.mockResolvedValueOnce(
        makePendingTxRecord({
          pickupOrder: {
            id: 'pickup-1',
            orderCode: 'PU-001',
            branchId: 'branch-1',
            status: PickupOrderStatus.CANCELLED,
            userId: 'user-1',
          },
        }),
      );

      const res = await h.service.handleMomoIpn({ orderId: 'MM20261212001' });
      expect(res).toEqual({ accepted: true });

      const updateCall = h.tx.paymentTransaction.updateMany.mock.calls[0] as [
        { data: { status: PaymentStatus; refundReason?: string } },
      ];
      expect(updateCall[0].data.status).toBe(PaymentStatus.REFUNDED);
      expect(updateCall[0].data.refundReason).toContain('đã hủy');
      expect(h.tx.pickupOrder.updateMany).not.toHaveBeenCalled();
    });

    it('returns ConflictException when Redis payment lock is already held', async () => {
      const h = createHarness();
      h.redis.set.mockResolvedValue(null);
      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: true,
        isSuccess: true,
        transactionCode: 'MM-LOCKED',
        amount: 150000,
        gatewayTransId: 'gw-1',
        responseCode: '0',
      });

      await expect(h.service.handleMomoIpn({ orderId: 'MM-LOCKED' })).rejects.toThrow(
        ConflictException,
      );
      expect(h.redis.set).toHaveBeenCalledTimes(3);
    });
  });

  describe('verifyReturn', () => {
    it('throws BadRequestException on verifyReturn with tampered MoMo signature', async () => {
      const h = createHarness();
      h.momoGateway.verifyCallback.mockReturnValue({
        isValidSignature: false,
        transactionCode: 'MM_BAD',
      });

      await expect(
        h.service.verifyReturn(PaymentProvider.MOMO, { orderId: 'MM_BAD' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('syncs pending SePay return by fetching order status from SePay API', async () => {
      const h = createHarness();
      const pending = makePendingTxRecord({
        transactionCode: 'SP001',
        provider: PaymentProvider.SEPAY,
      });
      h.prisma.paymentTransaction.findUnique
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce({ ...pending, status: PaymentStatus.SUCCESS });
      h.sepayGateway.fetchOrderStatus.mockResolvedValueOnce({
        found: true,
        orderStatus: 'CAPTURED',
        transactionStatus: 'APPROVED',
        amount: 150000,
        gatewayTransId: 'sp-gw-1',
        rawPayload: { data: {} },
      });

      const res = await h.service.verifyReturn(PaymentProvider.SEPAY, {
        order_invoice_number: 'SP001',
      });
      expect(res.status).toBe(PaymentStatus.SUCCESS);
      expect(h.sepayGateway.fetchOrderStatus).toHaveBeenCalledWith('SP001');
    });

    it('throws BadRequestException for unsupported return provider', async () => {
      const h = createHarness();
      await expect(h.service.verifyReturn(PaymentProvider.CASH, {})).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('cancelPendingPayment, getPaymentsByTarget and markRefunded', () => {
    it('cancels a pending deposit payment, cancels reservation and releases table locks', async () => {
      const h = createHarness();
      const txRecord = makePendingTxRecord({
        purpose: PaymentPurpose.RESERVATION_DEPOSIT,
        pickupOrderId: null,
        pickupOrder: null,
        reservationId: 'res-1',
        reservation: {
          id: 'res-1',
          branchId: 'branch-1',
          status: ReservationStatus.AWAITING_PAYMENT,
          tableId: 't1',
          userId: 'user-1',
          reservationDate: new Date('2026-12-25T00:00:00.000Z'),
          reservationTime: '18:00',
          reservationTables: [{ tableId: 't1' }],
        },
      });
      h.prisma.paymentTransaction.findUnique
        .mockResolvedValueOnce(txRecord)
        .mockResolvedValueOnce({ ...txRecord, status: PaymentStatus.FAILED });

      const res = await h.service.cancelPendingPayment('MM20261212001', customerUser);
      expect(res.status).toBe(PaymentStatus.FAILED);
      expect(h.tx.reservation.updateMany).toHaveBeenCalledTimes(1);
      expect(h.tableLockService.releaseSlotLocksByIds).toHaveBeenCalledWith(
        'branch-1',
        ['t1'],
        '2026-12-25',
        '18:00',
      );
      expect(h.tablesGateway.notifyTablesReleased).toHaveBeenCalledTimes(1);
      expect(h.notificationsService.onPaymentFailed).toHaveBeenCalledTimes(1);
    });

    it('returns existing details when cancelPendingPayment is called on non-pending tx', async () => {
      const h = createHarness();
      const paid = makePendingTxRecord({ status: PaymentStatus.SUCCESS });
      h.prisma.paymentTransaction.findUnique.mockResolvedValue(paid);

      const res = await h.service.cancelPendingPayment('MM20261212001', customerUser);
      expect(res.status).toBe(PaymentStatus.SUCCESS);
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
    });

    it('validates target arguments in getPaymentsByTarget and markRefunded', async () => {
      const h = createHarness();
      await expect(h.service.getPaymentsByTarget({}, customerUser)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        h.service.getPaymentsByTarget({ pickupOrderId: 'p1', reservationId: 'r1' }, customerUser),
      ).rejects.toThrow(BadRequestException);

      h.prisma.pickupOrder.findUnique.mockResolvedValueOnce(null);
      await expect(
        h.service.getPaymentsByTarget({ pickupOrderId: 'missing' }, customerUser),
      ).rejects.toThrow(NotFoundException);

      await expect(h.service.markRefunded({}, 'reason')).rejects.toThrow(BadRequestException);

      const count = await h.service.markRefunded({ reservationId: 'res-1' }, 'Hủy đơn');
      expect(count).toBe(1);
      const updateCall = h.prisma.paymentTransaction.updateMany.mock.calls[0] as [
        { where: { status: PaymentStatus; reservationId: string }; data: { status: PaymentStatus } },
      ];
      expect(updateCall[0].where).toEqual({
        status: PaymentStatus.SUCCESS,
        reservationId: 'res-1',
      });
      expect(updateCall[0].data.status).toBe(PaymentStatus.REFUNDED);
    });
  });
});
