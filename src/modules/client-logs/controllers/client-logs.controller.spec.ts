import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { GlobalExceptionFilter } from 'src/core/common/filters/global-exception.filter';
import { TransformInterceptor } from 'src/core/common/interceptors/transform.interceptor';
import { ClientLogsService } from '../services/client-logs.service';
import { ClientLogsController } from './client-logs.controller';

describe('ClientLogsController HTTP Integration (Supertest)', () => {
  let app: INestApplication;
  let warnSpy: jest.SpyInstance;

  beforeAll(async () => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [ClientLogsController],
      providers: [ClientLogsService],
    }).compile();

    app = moduleRef.createNestApplication();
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
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    warnSpy.mockClear();
  });

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  const validPayload = {
    source: 'window-error',
    message: 'Uncaught ReferenceError: x is not defined',
    stack: 'Error: x is not defined\n    at app.js:1:1',
    url: 'https://foodhub.hcmute.id.vn/reservation',
    userAgent: 'Mozilla/5.0 TestBrowser',
  };

  it('trả về 204 và gọi Logger.warn khi body hợp lệ', async () => {
    await request(httpServer())
      .post('/client-logs')
      .send(validPayload)
      .expect(204);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const firstCall = warnSpy.mock.calls[0] as [unknown, ...unknown[]];
    const logged = String(firstCall[0]);
    expect(logged).toContain('window-error');
    expect(logged).toContain(validPayload.message);
    expect(logged).toContain(validPayload.url);
    expect(logged).toContain(validPayload.userAgent);
    expect(logged).toContain('  | Error: x is not defined\n  |     at app.js:1:1');
  });

  it('thêm tiền tố | vào đầu mỗi dòng stack để chống chèn dòng log giả', async () => {
    const forgedStack = 'Error: boom\n[Nest] 1 - ERROR [Fake] forged line';
    await request(httpServer())
      .post('/client-logs')
      .send({ ...validPayload, stack: forgedStack })
      .expect(204);

    const firstCall = warnSpy.mock.calls[0] as [unknown, ...unknown[]];
    const logged = String(firstCall[0]);
    expect(logged).toContain('\n  | Error: boom\n  | [Nest] 1 - ERROR [Fake] forged line');
  });

  it('trả về 400 khi source không hợp lệ', async () => {
    await request(httpServer())
      .post('/client-logs')
      .send({ ...validPayload, source: 'invalid-source' })
      .expect(400);

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('trả về 400 khi message vượt quá 500 ký tự', async () => {
    await request(httpServer())
      .post('/client-logs')
      .send({ ...validPayload, message: 'a'.repeat(501) })
      .expect(400);

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('trả về 400 khi có trường lạ ngoài DTO', async () => {
    await request(httpServer())
      .post('/client-logs')
      .send({ ...validPayload, extraField: 'unexpected' })
      .expect(400);

    expect(warnSpy).not.toHaveBeenCalled();
  });
});
