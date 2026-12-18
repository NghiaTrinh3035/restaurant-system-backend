import { INestApplication, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { GlobalExceptionFilter } from 'src/core/common/filters/global-exception.filter';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import { HealthReport, HealthService } from '../services/health.service';
import { HealthController } from './health.controller';

describe('HealthController HTTP Integration (Supertest)', () => {
  let app: INestApplication;
  const prisma = { $queryRaw: jest.fn() };
  const redis = { ping: jest.fn() };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        HealthService,
        { provide: PrismaService, useValue: prisma },
        { provide: REDIS_CLIENT, useValue: redis },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];
  const reportOf = (body: unknown) => (body as { data: HealthReport }).data;

  beforeEach(() => {
    prisma.$queryRaw.mockReset();
    redis.ping.mockReset();
  });

  it('trả về 200 và không cho cache khi PostgreSQL và Redis đều hoạt động', async () => {
    prisma.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    redis.ping.mockResolvedValue('PONG');

    const res = await request(httpServer()).get('/health').expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    const report = reportOf(res.body);
    expect(report.status).toBe('ok');
    expect(report.checks.database.status).toBe('up');
    expect(report.checks.redis.status).toBe('up');
  });

  it('trả về 503 và đánh dấu down khi PostgreSQL lỗi, không lộ chi tiết lỗi', async () => {
    prisma.$queryRaw.mockRejectedValue(new Error("Can't reach database server at foodhub-postgres:5432"));
    redis.ping.mockResolvedValue('PONG');

    const res = await request(httpServer()).get('/health').expect(503);

    const report = reportOf(res.body);
    expect(report.status).toBe('error');
    expect(report.checks.database.status).toBe('down');
    expect(report.checks.redis.status).toBe('up');
    expect(JSON.stringify(res.body)).not.toContain('foodhub-postgres');
  });

  it('đánh dấu Redis down khi không phản hồi trong 3 giây', async () => {
    jest.useFakeTimers();
    prisma.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    redis.ping.mockReturnValue(new Promise(() => undefined));

    const reportPromise = app.get(HealthService).check();
    await jest.advanceTimersByTimeAsync(3000);
    const report = await reportPromise;
    jest.useRealTimers();

    expect(report.status).toBe('error');
    expect(report.checks.redis.status).toBe('down');
    expect(report.checks.database.status).toBe('up');
  });
});
