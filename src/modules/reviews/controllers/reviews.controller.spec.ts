import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import request from 'supertest';
import type { Server } from 'node:http';
import { Role } from '@prisma/client';
import { ReviewsController } from './reviews.controller';
import { ReviewsService } from '../services/reviews.service';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';

interface ApiBody<T> {
  success: boolean;
  data: T;
}

describe('ReviewsController', () => {
  let app: INestApplication;
  const httpServer = (): Server => app.getHttpServer() as Server;

  const mockReviewsService = {
    getMyReviews: jest.fn(),
    getBranchReviews: jest.fn(),
    getAdminReviews: jest.fn(),
    getBranchSummaries: jest.fn(),
  };

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ReviewsController],
      providers: [
        { provide: ReviewsService, useValue: mockReviewsService },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
          ctx.switchToHttp().getRequest().user = { id: 'admin-1', role: Role.ADMIN };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('preserves summary, items, and meta in /api/reviews/admin', async () => {
    const payload = {
      summary: {
        totalReviews: 2,
        visibleReviews: 2,
        hiddenReviews: 0,
        repliedReviews: 1,
        averageRating: 4.5,
      },
      items: [{ id: 'rev-1', overallRating: 4.3 }],
      meta: { page: 1, limit: 10, totalItems: 2, totalPages: 1, hasNextPage: false, hasPrevPage: false },
    };
    mockReviewsService.getAdminReviews.mockResolvedValueOnce(payload);

    const res = await request(httpServer())
      .get('/api/reviews/admin?page=1&limit=10')
      .expect(200);
    const body = res.body as ApiBody<typeof payload>;

    expect(body.success).toBe(true);
    expect(body.data).toEqual(payload);
  });

  it('preserves branch, summary, items, and meta in /api/reviews/branch/:branchId', async () => {
    const branchId = 'b1111111-1111-4111-a111-111111111111';
    const payload = {
      branch: { id: branchId, name: 'Chi nhánh Bến Nghé' },
      summary: {
        totalReviews: 1,
        averageRating: 4.3,
        foodAverage: 4,
        ambianceAverage: 5,
        serviceAverage: 4,
        distribution: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 },
      },
      items: [{ id: 'rev-1', overallRating: 4.3 }],
      meta: { page: 1, limit: 5, totalItems: 1, totalPages: 1, hasNextPage: false, hasPrevPage: false },
    };
    mockReviewsService.getBranchReviews.mockResolvedValueOnce(payload);

    const res = await request(httpServer())
      .get(`/api/reviews/branch/${branchId}?page=1&limit=5`)
      .expect(200);
    const body = res.body as ApiBody<typeof payload>;

    expect(body.success).toBe(true);
    expect(body.data).toEqual(payload);
  });

  it('preserves reviewed maps alongside items and meta in /api/reviews/my', async () => {
    const payload = {
      items: [{ id: 'rev-1', reservationId: 'res-1', overallRating: 4.3 }],
      reviewedReservations: { 'res-1': 4.3 },
      reviewedPickupOrders: {},
      meta: { page: 1, limit: 50, totalItems: 1, totalPages: 1, hasNextPage: false, hasPrevPage: false },
    };
    mockReviewsService.getMyReviews.mockResolvedValueOnce(payload);

    const res = await request(httpServer())
      .get('/api/reviews/my?page=1&limit=50')
      .expect(200);
    const body = res.body as ApiBody<typeof payload>;

    expect(body.success).toBe(true);
    expect(body.data).toEqual(payload);
  });
});
