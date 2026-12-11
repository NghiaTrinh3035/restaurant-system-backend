import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PickupOrderStatus, ReservationStatus, Role } from '@prisma/client';
import { ReviewsService } from './reviews.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

describe('ReviewsService', () => {
  const user: ICurrentUser = {
    id: 'user-1',
    email: 'customer@example.com',
    role: Role.USER,
  };

  let prisma: {
    reservation: { findUnique: jest.Mock };
    pickupOrder: { findUnique: jest.Mock };
    restaurantBranch: { findUnique: jest.Mock };
    review: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      create: jest.Mock;
      count: jest.Mock;
      aggregate: jest.Mock;
      groupBy: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
  };
  let redis: {
    get: jest.Mock;
    set: jest.Mock;
    scan: jest.Mock;
    unlink: jest.Mock;
  };
  let service: ReviewsService;

  beforeEach(() => {
    prisma = {
      reservation: { findUnique: jest.fn() },
      pickupOrder: { findUnique: jest.fn() },
      restaurantBranch: { findUnique: jest.fn() },
      review: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn(),
        groupBy: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
    };
    redis = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue('OK'),
      scan: jest.fn().mockResolvedValue(['0', []]),
      unlink: jest.fn().mockResolvedValue(1),
    };
    service = new ReviewsService(prisma as never, redis as never);
  });

  describe('createReview', () => {
    it('rejects when neither or both reservationId and pickupOrderId are supplied', async () => {
      await expect(
        service.createReview(user, {
          foodRating: 5,
          ambianceRating: 5,
          serviceRating: 5,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createReview(user, {
          reservationId: 'res-1',
          pickupOrderId: 'pu-1',
          foodRating: 5,
          ambianceRating: 5,
          serviceRating: 5,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects reviewing another user reservation (IDOR guard)', async () => {
      prisma.reservation.findUnique.mockResolvedValue({
        id: 'res-1',
        userId: 'other-user',
        branchId: 'branch-1',
        status: ReservationStatus.COMPLETED,
      });

      await expect(
        service.createReview(user, {
          reservationId: 'res-1',
          foodRating: 5,
          ambianceRating: 4,
          serviceRating: 5,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects reviewing a reservation that is not COMPLETED', async () => {
      prisma.reservation.findUnique.mockResolvedValue({
        id: 'res-1',
        userId: user.id,
        branchId: 'branch-1',
        status: ReservationStatus.SEATED,
      });

      await expect(
        service.createReview(user, {
          reservationId: 'res-1',
          foodRating: 5,
          ambianceRating: 4,
          serviceRating: 5,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate review for the same reservation', async () => {
      prisma.reservation.findUnique.mockResolvedValue({
        id: 'res-1',
        userId: user.id,
        branchId: 'branch-1',
        status: ReservationStatus.COMPLETED,
      });
      prisma.review.findUnique.mockResolvedValue({ id: 'rev-existing' });

      await expect(
        service.createReview(user, {
          reservationId: 'res-1',
          foodRating: 5,
          ambianceRating: 4,
          serviceRating: 5,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('creates a reservation review with rounded overallRating and invalidates cache', async () => {
      prisma.reservation.findUnique.mockResolvedValue({
        id: 'res-1',
        userId: user.id,
        branchId: 'branch-1',
        status: ReservationStatus.COMPLETED,
      });
      prisma.review.findUnique.mockResolvedValue(null);
      prisma.review.create.mockResolvedValue({
        id: 'rev-1',
        overallRating: 4.7,
        foodRating: 5,
        ambianceRating: 4,
        serviceRating: 5,
      });

      const result = await service.createReview(user, {
        reservationId: 'res-1',
        foodRating: 5,
        ambianceRating: 4,
        serviceRating: 5,
        comment: '  Món ăn ngon, phục vụ nhanh  ',
      });

      expect(result.overallRating).toBe(4.7);
      const [[createArg]] = prisma.review.create.mock.calls as [
        [{ data: Record<string, unknown> }],
      ];
      expect(createArg.data).toMatchObject({
        userId: user.id,
        branchId: 'branch-1',
        reservationId: 'res-1',
        pickupOrderId: null,
        overallRating: 4.7,
        comment: 'Món ăn ngon, phục vụ nhanh',
      });
      expect(redis.scan).toHaveBeenCalled();
    });

    it('creates a pickup order review when pickup order is COMPLETED', async () => {
      prisma.pickupOrder.findUnique.mockResolvedValue({
        id: 'pu-1',
        userId: user.id,
        branchId: 'branch-2',
        status: PickupOrderStatus.COMPLETED,
      });
      prisma.review.findUnique.mockResolvedValue(null);
      prisma.review.create.mockResolvedValue({
        id: 'rev-2',
        overallRating: 5,
      });

      const result = await service.createReview(user, {
        pickupOrderId: 'pu-1',
        foodRating: 5,
        ambianceRating: 5,
        serviceRating: 5,
      });

      expect(result.id).toBe('rev-2');
      const [[createArg]] = prisma.review.create.mock.calls as [
        [{ data: Record<string, unknown> }],
      ];
      expect(createArg.data).toMatchObject({
        branchId: 'branch-2',
        pickupOrderId: 'pu-1',
        reservationId: null,
        overallRating: 5,
      });
    });
  });

  describe('getBranchSummaries & getBranchReviews', () => {
    it('aggregates visible review summaries by branchId', async () => {
      prisma.review.groupBy.mockResolvedValue([
        { branchId: 'b-1', _avg: { overallRating: 4.666 }, _count: { id: 6 } },
      ]);

      const map = await service.getBranchSummaries();
      expect(map).toEqual({
        'b-1': { averageRating: 4.7, reviewCount: 6 },
      });
    });

    it('throws NotFoundException when branch does not exist', async () => {
      prisma.restaurantBranch.findUnique.mockResolvedValue(null);
      await expect(
        service.getBranchReviews('missing-branch', { page: 1, limit: 10 }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('moderateReview & deleteReview', () => {
    it('updates adminReply and visibility cleanly', async () => {
      prisma.review.findUnique.mockResolvedValue({ id: 'rev-1' });
      prisma.review.update.mockResolvedValue({
        id: 'rev-1',
        isVisible: false,
        adminReply: 'Cảm ơn góp ý của bạn.',
      });

      const updated = await service.moderateReview('rev-1', {
        isVisible: false,
        adminReply: '  Cảm ơn góp ý của bạn. ',
      });

      expect(updated.isVisible).toBe(false);
      const [[updateArg]] = prisma.review.update.mock.calls as [
        [{ where: { id: string }; data: { isVisible: boolean; adminReply: string; adminRepliedAt: Date } }],
      ];
      expect(updateArg.where).toEqual({ id: 'rev-1' });
      expect(updateArg.data.isVisible).toBe(false);
      expect(updateArg.data.adminReply).toBe('Cảm ơn góp ý của bạn.');
      expect(updateArg.data.adminRepliedAt).toBeInstanceOf(Date);
    });

    it('throws NotFoundException when deleting unknown review', async () => {
      prisma.review.findUnique.mockResolvedValue(null);
      await expect(service.deleteReview('unknown')).rejects.toThrow(NotFoundException);
    });
  });
});
