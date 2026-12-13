import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import request from 'supertest';
import { GlobalExceptionFilter } from 'src/core/common/filters/global-exception.filter';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import { RolesGuard } from 'src/core/common/guards/roles.guard';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { StatisticsController } from './statistics.controller';
import { StatisticsService } from '../services/statistics.service';

describe('StatisticsController HTTP Integration (Supertest + Guards + Validation)', () => {
  let app: INestApplication;

  const mockStatisticsService = {
    getRevenueStatistics: jest.fn().mockResolvedValue({
      range: { fromDate: '2026-12-01', toDate: '2026-12-12', groupBy: 'day', branchId: null },
      summary: {
        totalRevenue: 1000000,
        dineInRevenue: 800000,
        pickupRevenue: 200000,
        depositRevenue: 0,
        totalOrders: 5,
        averageOrderValue: 200000,
        previousPeriodRevenue: 500000,
        growthPercent: 100,
      },
      timeline: [],
      byBranch: [],
      byPaymentMethod: [],
      topItems: [],
    }),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [StatisticsController],
      providers: [
        Reflector,
        RolesGuard,
        { provide: StatisticsService, useValue: mockStatisticsService },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          const req = context.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: { id: string; role: Role };
          }>();
          const roleHeader = req.headers['x-test-role'];
          if (!roleHeader) {
            throw new UnauthorizedException('Missing auth');
          }
          req.user = { id: 'test-user', role: roleHeader as Role };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  it('returns 401 when unauthenticated', async () => {
    await request(httpServer()).get('/api/statistics/revenue').expect(401);
  });

  it('returns 403 when non-admin role requests revenue statistics', async () => {
    await request(httpServer())
      .get('/api/statistics/revenue')
      .set('x-test-role', Role.USER)
      .expect(403);
  });

  it('returns 400 when query violates DTO validation rules', async () => {
    await request(httpServer())
      .get('/api/statistics/revenue?fromDate=invalid-date')
      .set('x-test-role', Role.ADMIN)
      .expect(400);
  });

  it('returns 200 and standardized API envelope for ADMIN', async () => {
    const res = await request(httpServer())
      .get('/api/statistics/revenue?fromDate=2026-12-01&toDate=2026-12-12&groupBy=day')
      .set('x-test-role', Role.ADMIN)
      .expect(200);

    const body = res.body as {
      success: boolean;
      data: { summary: { totalRevenue: number } };
    };
    expect(body.success).toBe(true);
    expect(body.data.summary.totalRevenue).toBe(1000000);
    expect(mockStatisticsService.getRevenueStatistics).toHaveBeenCalledWith(
      expect.objectContaining({
        fromDate: '2026-12-01',
        toDate: '2026-12-12',
        groupBy: 'day',
      }),
    );
  });
});
