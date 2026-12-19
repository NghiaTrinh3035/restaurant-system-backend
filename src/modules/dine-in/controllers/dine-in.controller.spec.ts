import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role } from '@prisma/client';
import request from 'supertest';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { DineInService } from '../services/dine-in.service';
import { DineInController } from './dine-in.controller';

const validTableUuid = '11111111-1111-4111-8111-111111111111';
const validInvoiceUuid = '22222222-2222-4222-8222-222222222222';
const validMenuUuid = '33333333-3333-4333-8333-333333333333';

const usersByToken: Record<string, ICurrentUser> = {
  user: { id: 'u1', email: 'u@foodhub.vn', role: Role.USER, branchId: null },
  staff: { id: 's1', email: 's@foodhub.vn', role: Role.STAFF, branchId: 'branch-1' },
};

describe('DineInController (HTTP)', () => {
  let app: INestApplication;
  const dineInService = {
    getTableSession: jest.fn(),
    openTableSession: jest.fn(),
    createOrderBatch: jest.fn(),
    requestPayment: jest.fn(),
    checkoutInvoice: jest.fn(),
    getInvoiceById: jest.fn(),
  };

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [DineInController],
      providers: [{ provide: DineInService, useValue: dineInService }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: ICurrentUser;
          }>();
          const auth = req.headers.authorization;
          if (!auth) throw new UnauthorizedException();
          const matched = usersByToken[auth.replace(/^Bearer\s+/i, '')];
          if (!matched) throw new UnauthorizedException();
          req.user = matched;
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('validates DTOs and UUID params with 400', async () => {
    await request(httpServer()).get('/dine-in/tables/bad-id/session').expect(400);
    await request(httpServer())
      .post(`/dine-in/tables/${validTableUuid}/orders`)
      .send({ items: [] })
      .expect(400);
    await request(httpServer())
      .post(`/dine-in/invoices/${validInvoiceUuid}/checkout`)
      .set('Authorization', 'Bearer staff')
      .send({ paymentMethod: 'CASH', discountAmount: -1 })
      .expect(400);

    // Regression #86: unsupported paymentMethod values must fail DTO validation
    await request(httpServer())
      .post(`/dine-in/invoices/${validInvoiceUuid}/checkout`)
      .set('Authorization', 'Bearer staff')
      .send({ paymentMethod: 'BITCOIN' })
      .expect(400);
  });

  it('enforces 401 unauthenticated and 403 forbidden role/branch on invoice routes', async () => {
    await request(httpServer()).get(`/dine-in/invoices/${validInvoiceUuid}`).expect(401);
    await request(httpServer())
      .post(`/dine-in/invoices/${validInvoiceUuid}/checkout`)
      .send({ paymentMethod: 'CASH' })
      .expect(401);

    await request(httpServer())
      .post(`/dine-in/invoices/${validInvoiceUuid}/checkout`)
      .set('Authorization', 'Bearer user')
      .send({ paymentMethod: 'CASH' })
      .expect(403);

    dineInService.getInvoiceById.mockRejectedValueOnce(new ForbiddenException('Sai chi nhánh'));
    await request(httpServer())
      .get(`/dine-in/invoices/${validInvoiceUuid}`)
      .set('Authorization', 'Bearer staff')
      .expect(403);
  });

  it('returns 200/201 for valid dine-in endpoints', async () => {
    dineInService.getTableSession.mockResolvedValue({ table: { id: validTableUuid }, menu: [] });
    await request(httpServer()).get(`/dine-in/tables/${validTableUuid}/session`).expect(200);

    dineInService.openTableSession.mockResolvedValue({ id: validInvoiceUuid });
    await request(httpServer())
      .post(`/dine-in/tables/${validTableUuid}/open`)
      .send({ customerName: 'Khách', guestCount: 2 })
      .expect(201);

    dineInService.createOrderBatch.mockResolvedValue({ batch: { id: 'b1' } });
    await request(httpServer())
      .post(`/dine-in/tables/${validTableUuid}/orders`)
      .send({ items: [{ menuItemId: validMenuUuid, quantity: 2 }] })
      .expect(201);

    dineInService.requestPayment.mockResolvedValue({ status: 'PAYMENT_PENDING' });
    await request(httpServer())
      .post(`/dine-in/tables/${validTableUuid}/request-payment`)
      .expect(200);

    dineInService.checkoutInvoice.mockResolvedValue({ status: 'PAID' });
    await request(httpServer())
      .post(`/dine-in/invoices/${validInvoiceUuid}/checkout`)
      .set('Authorization', 'Bearer staff')
      .send({ paymentMethod: 'CASH' })
      .expect(200);
  });
});
