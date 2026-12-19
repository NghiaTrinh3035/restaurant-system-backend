import {
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PaymentProvider, ReservationStatus, Role } from '@prisma/client';
import request from 'supertest';
import { ReservationsController } from './reservations.controller';
import { ReservationsService } from '../services/reservations.service';
import { ReservationAvailabilityService } from '../services/reservation-availability.service';
import { ReservationBillingService } from '../services/reservation-billing.service';
import { JwtAuthGuard } from 'src/core/common/guards/jwt-auth.guard';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

const validUuid = '11111111-1111-4111-8111-111111111111';
const validBranchUuid = '22222222-2222-4222-8222-222222222222';

const usersByToken: Record<string, ICurrentUser> = {
  user: { id: 'user-1', email: 'user@foodhub.vn', role: Role.USER, branchId: null },
  staff: { id: 'staff-1', email: 'staff@foodhub.vn', role: Role.STAFF, branchId: validBranchUuid },
  kitchen: { id: 'k-1', email: 'k@foodhub.vn', role: Role.KITCHEN, branchId: validBranchUuid },
};

describe('ReservationsController (HTTP)', () => {
  let app: INestApplication;
  const reservationsService = {
    createReservation: jest.fn(),
    getMyReservations: jest.fn(),
    getReservations: jest.fn(),
    getReservationQrPng: jest.fn(),
    getReservationById: jest.fn(),
    cancelReservation: jest.fn(),
    getPreOrders: jest.fn(),
    addOrUpdatePreOrders: jest.fn(),
    updateReservationStatus: jest.fn(),
    checkInQr: jest.fn(),
  };
  const availabilityService = {
    getAvailableSlots: jest.fn(),
  };
  const billingService = {
    getReservationBill: jest.fn(),
    settleReservationBill: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ReservationsController],
      providers: [
        { provide: ReservationsService, useValue: reservationsService },
        { provide: ReservationAvailabilityService, useValue: availabilityService },
        { provide: ReservationBillingService, useValue: billingService },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: ICurrentUser;
          }>();
          const auth = req.headers.authorization;
          if (!auth) {
            throw new UnauthorizedException();
          }
          const token = auth.replace(/^Bearer\s+/i, '');
          const matched = usersByToken[token];
          if (!matched) {
            throw new UnauthorizedException();
          }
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

  const httpServer = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('POST /reservations validates DTO (400) and creates reservation (201)', async () => {
    await request(httpServer())
      .post('/reservations')
      .send({ branchId: 'not-a-uuid', guestCount: 0 })
      .expect(400);

    reservationsService.createReservation.mockResolvedValue({ id: validUuid });
    const res = await request(httpServer())
      .post('/reservations')
      .send({
        branchId: validBranchUuid,
        customerName: 'Nguyen Van A',
        customerPhone: '0901234567',
        guestCount: 4,
        reservationDate: '2026-12-25',
        reservationTime: '18:30',
      })
      .expect(201);

    expect(res.body).toEqual({ id: validUuid });
  });

  it('GET /reservations/available-slots returns 200 and GET /:code/qr.png returns PNG', async () => {
    availabilityService.getAvailableSlots.mockResolvedValue({ slots: [] });
    await request(httpServer())
      .get(`/reservations/available-slots?branchId=${validBranchUuid}&date=2026-12-25`)
      .expect(200);

    reservationsService.getReservationQrPng.mockResolvedValue(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const png = await request(httpServer())
      .get('/reservations/RES-001/qr.png?sig=abc')
      .expect(200);
    expect(png.headers['content-type']).toContain('image/png');
  });

  it('enforces 401 unauthenticated and 403 forbidden role/branch on protected endpoints', async () => {
    await request(httpServer()).get('/reservations').expect(401);
    await request(httpServer()).get('/reservations/my-history').expect(401);

    await request(httpServer())
      .get('/reservations')
      .set('Authorization', 'Bearer kitchen')
      .expect(403);

    await request(httpServer())
      .patch(`/reservations/${validUuid}/status`)
      .set('Authorization', 'Bearer user')
      .send({ status: ReservationStatus.CONFIRMED })
      .expect(403);

    reservationsService.updateReservationStatus.mockRejectedValueOnce(
      new ForbiddenException('Sai chi nhánh'),
    );
    await request(httpServer())
      .patch(`/reservations/${validUuid}/status`)
      .set('Authorization', 'Bearer staff')
      .send({ status: ReservationStatus.CONFIRMED })
      .expect(403);
  });

  it('returns 400 on invalid UUID or DTO and 200 on valid staff/user actions', async () => {
    await request(httpServer())
      .patch('/reservations/not-uuid/cancel')
      .set('Authorization', 'Bearer user')
      .expect(400);

    await request(httpServer())
      .post(`/reservations/${validUuid}/settle`)
      .set('Authorization', 'Bearer staff')
      .send({ paymentMethod: 'INVALID_METHOD' })
      .expect(400);

    reservationsService.updateReservationStatus.mockResolvedValue({
      id: validUuid,
      status: ReservationStatus.CONFIRMED,
    });
    await request(httpServer())
      .patch(`/reservations/${validUuid}/status`)
      .set('Authorization', 'Bearer staff')
      .send({ status: ReservationStatus.CONFIRMED })
      .expect(200);

    billingService.settleReservationBill.mockResolvedValue({ isSettled: true });
    await request(httpServer())
      .post(`/reservations/${validUuid}/settle`)
      .set('Authorization', 'Bearer staff')
      .send({ paymentMethod: PaymentProvider.CASH })
      .expect(200);

    reservationsService.checkInQr.mockResolvedValue({ status: ReservationStatus.SEATED });
    await request(httpServer())
      .post('/reservations/check-in-qr')
      .set('Authorization', 'Bearer staff')
      .send({ reservationCode: 'RES-001' })
      .expect(200);

    reservationsService.cancelReservation.mockResolvedValue({ status: ReservationStatus.CANCELLED });
    await request(httpServer())
      .patch(`/reservations/${validUuid}/cancel`)
      .set('Authorization', 'Bearer user')
      .send({ reason: 'Bận việc' })
      .expect(200);
  });
});
