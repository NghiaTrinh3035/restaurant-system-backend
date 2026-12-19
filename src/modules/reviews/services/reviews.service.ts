import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { PickupOrderStatus, Prisma, ReservationStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import {
  CACHE_PREFIX,
  CACHE_TTL,
  getCachedJson,
  invalidateCacheByPrefix,
  setCachedJson,
} from 'src/redis/redis-cache.helper';
import { PaginationMetaDto } from 'src/core/dto/api-response.dto';
import { PaginationQueryDto } from 'src/core/dto/pagination-query.dto';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { CreateReviewDto } from '../dto/create-review.dto';
import { QueryReviewDto } from '../dto/query-review.dto';
import { ModerateReviewDto } from '../dto/moderate-review.dto';

export interface BranchRatingSummary {
  averageRating: number;
  reviewCount: number;
}

const REVIEW_INCLUDE = {
  user: {
    select: {
      id: true,
      fullName: true,
      avatar: true,
    },
  },
  branch: {
    select: {
      id: true,
      name: true,
    },
  },
  reservation: {
    select: {
      id: true,
      reservationCode: true,
      reservationDate: true,
    },
  },
  pickupOrder: {
    select: {
      id: true,
      orderCode: true,
      pickupDate: true,
    },
  },
} satisfies Prisma.ReviewInclude;

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  private round1(value: number): number {
    return Math.round(value * 10) / 10;
  }

  private async invalidateReviewCaches(): Promise<void> {
    await invalidateCacheByPrefix(this.redis, CACHE_PREFIX.REVIEWS);
  }

  private async resolveReservationReviewBranch(
    reservationId: string,
    userId: string,
  ): Promise<string> {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id: reservationId },
      select: { id: true, userId: true, branchId: true, status: true },
    });

    if (!reservation) {
      throw new NotFoundException('Không tìm thấy đơn đặt bàn tương ứng.');
    }
    if (reservation.userId !== userId) {
      throw new ForbiddenException('Bạn không có quyền đánh giá đơn đặt bàn của người khác.');
    }
    if (reservation.status !== ReservationStatus.COMPLETED) {
      throw new BadRequestException('Chỉ có thể gửi đánh giá sau khi lượt đặt bàn đã hoàn tất.');
    }

    const existing = await this.prisma.review.findUnique({
      where: { reservationId: reservation.id },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Đơn đặt bàn này đã được đánh giá trước đó.');
    }

    return reservation.branchId;
  }

  private async resolvePickupOrderReviewBranch(
    pickupOrderId: string,
    userId: string,
  ): Promise<string> {
    const pickupOrder = await this.prisma.pickupOrder.findUnique({
      where: { id: pickupOrderId },
      select: { id: true, userId: true, branchId: true, status: true },
    });

    if (!pickupOrder) {
      throw new NotFoundException('Không tìm thấy đơn đặt món mang về tương ứng.');
    }
    if (pickupOrder.userId !== userId) {
      throw new ForbiddenException('Bạn không có quyền đánh giá đơn mang về của người khác.');
    }
    if (pickupOrder.status !== PickupOrderStatus.COMPLETED) {
      throw new BadRequestException('Chỉ có thể gửi đánh giá sau khi đơn mang về đã hoàn tất.');
    }

    const existing = await this.prisma.review.findUnique({
      where: { pickupOrderId: pickupOrder.id },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Đơn mang về này đã được đánh giá trước đó.');
    }

    return pickupOrder.branchId;
  }

  async createReview(user: ICurrentUser, dto: CreateReviewDto) {
    const hasReservation = Boolean(dto.reservationId);
    const hasPickupOrder = Boolean(dto.pickupOrderId);

    if (hasReservation === hasPickupOrder) {
      throw new BadRequestException(
        'Vui lòng chọn chính xác một đơn đặt bàn hoặc một đơn mang về để đánh giá.',
      );
    }

    const branchId = dto.reservationId
      ? await this.resolveReservationReviewBranch(dto.reservationId, user.id)
      : await this.resolvePickupOrderReviewBranch(dto.pickupOrderId!, user.id);

    const overallRating = this.round1(
      (dto.foodRating + dto.ambianceRating + dto.serviceRating) / 3,
    );
    const trimmedComment = dto.comment?.trim() || null;

    const created = await this.prisma.review.create({
      data: {
        userId: user.id,
        branchId,
        reservationId: dto.reservationId ?? null,
        pickupOrderId: dto.pickupOrderId ?? null,
        foodRating: dto.foodRating,
        ambianceRating: dto.ambianceRating,
        serviceRating: dto.serviceRating,
        overallRating,
        comment: trimmedComment,
      },
      include: REVIEW_INCLUDE,
    });

    await this.invalidateReviewCaches();
    return created;
  }

  async getBranchSummaries(): Promise<Record<string, BranchRatingSummary>> {
    const cacheKey = `${CACHE_PREFIX.REVIEWS}branch-summaries`;
    const cached = await getCachedJson<Record<string, BranchRatingSummary>>(
      this.redis,
      cacheKey,
    );
    if (cached) {
      return cached;
    }

    const grouped = await this.prisma.review.groupBy({
      by: ['branchId'],
      where: { isVisible: true },
      _avg: { overallRating: true },
      _count: { id: true },
    });

    const summaryMap: Record<string, BranchRatingSummary> = {};
    for (const row of grouped) {
      summaryMap[row.branchId] = {
        averageRating: this.round1(row._avg.overallRating ?? 0),
        reviewCount: row._count.id,
      };
    }

    await setCachedJson(this.redis, cacheKey, summaryMap, CACHE_TTL.REVIEWS_SECONDS);
    return summaryMap;
  }

  async getBranchReviews(branchId: string, query: PaginationQueryDto) {
    const branch = await this.prisma.restaurantBranch.findUnique({
      where: { id: branchId },
      select: { id: true, name: true },
    });
    if (!branch) {
      throw new NotFoundException('Không tìm thấy chi nhánh nhà hàng.');
    }

    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.ReviewWhereInput = {
      branchId,
      isVisible: true,
    };

    const [items, totalItems, aggregates, allVisibleRatings] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: REVIEW_INCLUDE,
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.aggregate({
        where,
        _avg: {
          overallRating: true,
          foodRating: true,
          ambianceRating: true,
          serviceRating: true,
        },
        _count: { id: true },
      }),
      this.prisma.review.findMany({
        where,
        select: { overallRating: true },
      }),
    ]);

    const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const r of allVisibleRatings) {
      const bucket = Math.min(5, Math.max(1, Math.round(r.overallRating)));
      distribution[bucket] += 1;
    }

    return {
      branch,
      summary: {
        totalReviews: aggregates._count.id,
        averageRating: this.round1(aggregates._avg.overallRating ?? 0),
        foodAverage: this.round1(aggregates._avg.foodRating ?? 0),
        ambianceAverage: this.round1(aggregates._avg.ambianceRating ?? 0),
        serviceAverage: this.round1(aggregates._avg.serviceRating ?? 0),
        distribution,
      },
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getMyReviews(user: ICurrentUser, query: PaginationQueryDto) {
    const page = query.page || 1;
    const limit = query.limit || 50;
    const skip = (page - 1) * limit;

    const where: Prisma.ReviewWhereInput = { userId: user.id };
    const [items, totalItems, allUserReviews] = await Promise.all([
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: REVIEW_INCLUDE,
      }),
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        select: { reservationId: true, pickupOrderId: true, overallRating: true },
      }),
    ]);

    const reviewedReservations: Record<string, number> = {};
    const reviewedPickupOrders: Record<string, number> = {};
    for (const r of allUserReviews) {
      if (r.reservationId) reviewedReservations[r.reservationId] = r.overallRating;
      if (r.pickupOrderId) reviewedPickupOrders[r.pickupOrderId] = r.overallRating;
    }

    return {
      items,
      reviewedReservations,
      reviewedPickupOrders,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async getAdminReviews(query: QueryReviewDto) {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const skip = (page - 1) * limit;

    const where: Prisma.ReviewWhereInput = {};
    if (query.branchId) {
      where.branchId = query.branchId;
    }
    if (query.minRating !== undefined) {
      where.overallRating = { gte: query.minRating };
    }
    if (query.isVisible !== undefined) {
      where.isVisible = query.isVisible;
    }
    if (query.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { comment: { contains: term, mode: 'insensitive' } },
        { adminReply: { contains: term, mode: 'insensitive' } },
        { user: { fullName: { contains: term, mode: 'insensitive' } } },
        { branch: { name: { contains: term, mode: 'insensitive' } } },
      ];
    }

    const [items, totalItems, totalAll, visibleCount, repliedCount, avgAgg] =
      await Promise.all([
        this.prisma.review.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: limit,
          include: REVIEW_INCLUDE,
        }),
        this.prisma.review.count({ where }),
        this.prisma.review.count(),
        this.prisma.review.count({ where: { isVisible: true } }),
        this.prisma.review.count({ where: { adminReply: { not: null } } }),
        this.prisma.review.aggregate({
          where: { isVisible: true },
          _avg: { overallRating: true },
        }),
      ]);

    return {
      summary: {
        totalReviews: totalAll,
        visibleReviews: visibleCount,
        hiddenReviews: totalAll - visibleCount,
        repliedReviews: repliedCount,
        averageRating: this.round1(avgAgg._avg.overallRating ?? 0),
      },
      items,
      meta: new PaginationMetaDto(page, limit, totalItems),
    };
  }

  async moderateReview(id: string, dto: ModerateReviewDto) {
    const existing = await this.prisma.review.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy đánh giá tương ứng.');
    }

    const data: Prisma.ReviewUpdateInput = {};
    if (dto.isVisible !== undefined) {
      data.isVisible = dto.isVisible;
    }
    if (dto.adminReply !== undefined) {
      const trimmed = dto.adminReply.trim();
      data.adminReply = trimmed || null;
      data.adminRepliedAt = trimmed ? new Date() : null;
    }

    const updated = await this.prisma.review.update({
      where: { id },
      data,
      include: REVIEW_INCLUDE,
    });

    await this.invalidateReviewCaches();
    return updated;
  }

  async deleteReview(id: string) {
    const existing = await this.prisma.review.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Không tìm thấy đánh giá tương ứng.');
    }

    await this.prisma.review.delete({ where: { id } });
    await this.invalidateReviewCaches();
    return { deletedId: id };
  }
}
