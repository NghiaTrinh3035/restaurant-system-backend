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
  Prisma,
  ReservationStatus,
  Role,
} from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  assertPaymentOwnership,
  formatTransactionWithTarget,
  resolvePaymentTarget,
} from './payment-target.helper';

const ownerUser: ICurrentUser = {
  id: 'user-1',
  email: 'u1@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

const otherUser: ICurrentUser = {
  id: 'user-2',
  email: 'u2@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

const staffBranch1: ICurrentUser = {
  id: 'staff-1',
  email: 's1@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-1',
};

const kitchenUser: ICurrentUser = {
  id: 'kitchen-1',
  email: 'k@foodhub.vn',
  role: Role.KITCHEN,
  branchId: 'branch-1',
};

describe('payment-target.helper', () => {
  describe('assertPaymentOwnership', () => {
    it('blocks kitchen role, unauthenticated owned orders, non-owners and cross-branch staff', () => {
      expect(() => assertPaymentOwnership('user-1', 'branch-1', kitchenUser)).toThrow(
        ForbiddenException,
      );
      expect(() => assertPaymentOwnership('user-1', 'branch-1', undefined)).toThrow(
        UnauthorizedException,
      );
      expect(() => assertPaymentOwnership('user-1', 'branch-1', otherUser)).toThrow(
        ForbiddenException,
      );
      expect(() => assertPaymentOwnership(null, 'branch-1', ownerUser)).toThrow(
        ForbiddenException,
      );
      expect(() => assertPaymentOwnership('user-1', 'branch-2', staffBranch1)).toThrow(
        ForbiddenException,
      );
      expect(() => assertPaymentOwnership('user-1', 'branch-1', ownerUser)).not.toThrow();
      expect(() => assertPaymentOwnership('user-1', 'branch-1', staffBranch1)).not.toThrow();
    });
  });

  describe('resolvePaymentTarget', () => {
    it('validates mutually exclusive pickupOrderId / reservationId params', async () => {
      const prisma = {
        pickupOrder: { findUnique: jest.fn() },
        reservation: { findUnique: jest.fn() },
      } as unknown as Pick<PrismaService, 'pickupOrder' | 'reservation'>;

      await expect(
        resolvePaymentTarget(
          prisma,
          {
            provider: PaymentProvider.MOMO,
            purpose: PaymentPurpose.PICKUP_ORDER,
            reservationId: 'r1',
          },
          ownerUser,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        resolvePaymentTarget(
          prisma,
          {
            provider: PaymentProvider.MOMO,
            purpose: PaymentPurpose.RESERVATION_DEPOSIT,
            pickupOrderId: 'p1',
          },
          ownerUser,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects missing, cancelled, already-paid or unauthorized pickup orders', async () => {
      const pickupFindUnique = jest.fn();
      const prisma = {
        pickupOrder: { findUnique: pickupFindUnique },
        reservation: { findUnique: jest.fn() },
      } as unknown as Pick<PrismaService, 'pickupOrder' | 'reservation'>;
      const dto = {
        provider: PaymentProvider.MOMO,
        purpose: PaymentPurpose.PICKUP_ORDER,
        pickupOrderId: 'pu-1',
      };

      pickupFindUnique.mockResolvedValueOnce(null);
      await expect(resolvePaymentTarget(prisma, dto, ownerUser)).rejects.toThrow(NotFoundException);

      pickupFindUnique.mockResolvedValueOnce({
        id: 'pu-1',
        orderCode: 'PU-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: PickupOrderStatus.CANCELLED,
        totalAmount: new Prisma.Decimal(100000),
        payments: [],
      });
      await expect(resolvePaymentTarget(prisma, dto, ownerUser)).rejects.toThrow(BadRequestException);

      pickupFindUnique.mockResolvedValueOnce({
        id: 'pu-1',
        orderCode: 'PU-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: PickupOrderStatus.PENDING,
        totalAmount: new Prisma.Decimal(100000),
        payments: [{ id: 'paid-1' }],
      });
      await expect(resolvePaymentTarget(prisma, dto, ownerUser)).rejects.toThrow(ConflictException);

      pickupFindUnique.mockResolvedValueOnce({
        id: 'pu-1',
        orderCode: 'PU-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: PickupOrderStatus.PENDING,
        totalAmount: new Prisma.Decimal(100000),
        payments: [],
      });
      await expect(resolvePaymentTarget(prisma, dto, otherUser)).rejects.toThrow(ForbiddenException);
    });

    it('resolves reservation deposit and settlement targets and rejects invalid states', async () => {
      const resFindUnique = jest.fn();
      const prisma = {
        pickupOrder: { findUnique: jest.fn() },
        reservation: { findUnique: resFindUnique },
      } as unknown as Pick<PrismaService, 'pickupOrder' | 'reservation'>;

      resFindUnique.mockResolvedValueOnce({
        id: 'res-1',
        reservationCode: 'RES-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: ReservationStatus.CANCELLED,
        orders: [],
        invoices: [],
        payments: [],
      });
      await expect(
        resolvePaymentTarget(
          prisma,
          {
            provider: PaymentProvider.MOMO,
            purpose: PaymentPurpose.RESERVATION_DEPOSIT,
            reservationId: 'res-1',
          },
          ownerUser,
        ),
      ).rejects.toThrow(BadRequestException);

      resFindUnique.mockResolvedValueOnce({
        id: 'res-1',
        reservationCode: 'RES-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: ReservationStatus.AWAITING_PAYMENT,
        orders: [{ unitPrice: 120000, quantity: 2 }],
        invoices: [],
        payments: [],
      });
      const depositTarget = await resolvePaymentTarget(
        prisma,
        {
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          reservationId: 'res-1',
        },
        ownerUser,
      );
      expect(depositTarget.amount).toBe(240000);

      resFindUnique.mockResolvedValueOnce({
        id: 'res-1',
        reservationCode: 'RES-1',
        branchId: 'branch-1',
        userId: 'user-1',
        status: ReservationStatus.SEATED,
        orders: [{ unitPrice: 200000, quantity: 2 }],
        invoices: [],
        payments: [
          {
            id: 'dep-1',
            purpose: PaymentPurpose.RESERVATION_DEPOSIT,
            status: PaymentStatus.SUCCESS,
            amount: 150000,
          },
        ],
      });
      const settleTarget = await resolvePaymentTarget(
        prisma,
        {
          provider: PaymentProvider.SEPAY,
          purpose: PaymentPurpose.RESERVATION_SETTLEMENT,
          reservationId: 'res-1',
        },
        ownerUser,
      );
      expect(settleTarget.amount).toBe(250000);
    });
  });

  it('formats transaction payload with numeric amount and target summary', () => {
    const formatted = formatTransactionWithTarget({
      id: 'tx-1',
      transactionCode: 'MM1',
      provider: PaymentProvider.MOMO,
      purpose: PaymentPurpose.PICKUP_ORDER,
      status: PaymentStatus.SUCCESS,
      amount: new Prisma.Decimal(125000),
      gatewayResponseCode: '0',
      paidAt: null,
      expiresAt: new Date(),
      createdAt: new Date(),
      pickupOrder: {
        id: 'pu-1',
        orderCode: 'PU-1',
        branchId: 'branch-1',
        status: PickupOrderStatus.CONFIRMED,
      },
      reservation: null,
    });
    expect(formatted.amount).toBe(125000);
    expect(formatted.pickupOrder?.orderCode).toBe('PU-1');
    expect(formatted.reservation).toBeNull();
  });
});
