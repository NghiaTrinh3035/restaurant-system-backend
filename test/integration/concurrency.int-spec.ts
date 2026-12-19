import { PaymentProvider, PaymentStatus, ReservationStatus } from '@prisma/client';
import request from 'supertest';
import {
  addDaysToDateString,
  getLocalNow,
} from 'src/modules/reservations/helpers/reservation.helper';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import {
  IntegrationTestContext,
  SeededIntegrationFixtures,
  createIntegrationApp,
  resetTestState,
  seedIntegrationFixtures,
} from './setup-app';

interface ReservationCreateResponse {
  success: boolean;
  data: {
    id: string;
    reservationCode: string;
    status: ReservationStatus;
    payment: {
      transactionCode: string;
      amount: number;
    };
  };
}

describe('Concurrency & Idempotency (real PostgreSQL + Redis)', () => {
  let ctx: IntegrationTestContext;
  let fixtures: SeededIntegrationFixtures;
  let bookingDate: string;

  beforeAll(async () => {
    ctx = await createIntegrationApp();
  });

  beforeEach(async () => {
    await resetTestState(ctx.prisma, ctx.redis);
    fixtures = await seedIntegrationFixtures(ctx.prisma, ctx.authJwt);
    bookingDate = addDaysToDateString(getLocalNow().date, 1);
  });

  afterAll(async () => {
    if (ctx) {
      await ctx.close();
    }
  });

  it('allows only one customer to hold the same table simultaneously via Redis lock', async () => {
    const tableLockService = ctx.app.get(TableLockService);
    const slot = {
      branchId: fixtures.branchA.id,
      tableId: fixtures.tableA1.id,
      date: bookingDate,
      time: '18:00',
    };

    const [lock1, lock2] = await Promise.all([
      tableLockService.lockTable(slot, {
        id: fixtures.customer1.id,
        email: fixtures.customer1.email,
      }),
      tableLockService.lockTable(slot, {
        id: fixtures.customer2.id,
        email: fixtures.customer2.email,
      }),
    ]);

    const succeeded = [lock1, lock2].filter((result) => result.success);
    const failed = [lock1, lock2].filter((result) => !result.success);

    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toContain('khách hàng khác');

    const ownerId = await tableLockService.getLockOwner(slot);
    expect(ownerId).toBe(succeeded[0].lockInfo?.lockedBy);
  });

  it('creates only one reservation across 10 concurrent bookings for the same single-table slot', async () => {
    const server = ctx.app.getHttpServer();

    const requests = Array.from({ length: 10 }, (_, idx) =>
      request(server)
        .post('/api/reservations')
        .set('X-Forwarded-For', `10.1.0.${idx + 1}`)
        .send({
          branchId: fixtures.branchA.id,
          customerName: `Guest ${idx + 1}`,
          customerPhone: `09012345${String(idx).padStart(2, '0')}`,
          guestCount: 4,
          reservationDate: bookingDate,
          reservationTime: '18:00',
        }),
    );

    const responses = await Promise.all(requests);
    const created = responses.filter((res) => res.status === 201);
    const rejected = responses.filter((res) => res.status !== 201);

    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(9);
    for (const res of rejected) {
      // Serializable conflicts map to 409; subsequent committed reads reject with 400.
      expect([400, 409]).toContain(res.status);
    }

    const dbCount = await ctx.prisma.reservation.count({
      where: {
        branchId: fixtures.branchA.id,
        reservationTime: '18:00',
      },
    });
    expect(dbCount).toBe(1);
  });

  it('records a valid SePay IPN exactly once when sent 5 times in parallel', async () => {
    const sepaySecret = process.env.SEPAY_SECRET_KEY;
    if (!sepaySecret) {
      throw new Error('SEPAY_SECRET_KEY is required for IPN integration test.');
    }

    const tableLockService = ctx.app.get(TableLockService);
    await tableLockService.lockTable(
      {
        branchId: fixtures.branchA.id,
        tableId: fixtures.tableA1.id,
        date: bookingDate,
        time: '18:00',
      },
      { id: fixtures.customer1.id, email: fixtures.customer1.email },
    );

    const server = ctx.app.getHttpServer();
    const createRes = await request(server)
      .post('/api/reservations')
      .set('Authorization', `Bearer ${fixtures.customer1.token}`)
      .set('X-Forwarded-For', '10.1.1.10')
      .send({
        branchId: fixtures.branchA.id,
        tableId: fixtures.tableA1.id,
        customerName: 'IPN Customer',
        customerPhone: '0909888777',
        customerEmail: fixtures.customer1.email,
        guestCount: 4,
        reservationDate: bookingDate,
        reservationTime: '18:00',
        preOrders: [{ menuItemId: fixtures.menuItem1.id, quantity: 2 }],
        paymentProvider: PaymentProvider.SEPAY,
      });

    expect(createRes.status).toBe(201);
    const body = createRes.body as ReservationCreateResponse;
    const reservationId = body.data.id;
    const transactionCode = body.data.payment.transactionCode;
    const amount = body.data.payment.amount;

    const ipnPayload = {
      timestamp: Math.floor(Date.now() / 1000),
      notification_type: 'ORDER_PAID',
      order: {
        id: 'sepay-ord-001',
        order_invoice_number: transactionCode,
        order_status: 'CAPTURED',
        order_amount: amount,
        order_currency: 'VND',
      },
      transaction: {
        transaction_id: 'sepay-tx-001',
        transaction_status: 'APPROVED',
        transaction_amount: amount,
        transaction_currency: 'VND',
      },
    };

    const invalidRes = await request(server)
      .post('/api/payments/sepay/ipn')
      .set('X-Secret-Key', 'wrong-secret-key')
      .set('X-Forwarded-For', '10.1.1.20')
      .send(ipnPayload);
    expect(invalidRes.status).toBe(401);

    const ipnResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(server)
          .post('/api/payments/sepay/ipn')
          .set('X-Secret-Key', sepaySecret)
          .set('X-Forwarded-For', `10.1.1.${30 + idx}`)
          .send(ipnPayload),
      ),
    );

    const accepted = ipnResponses.filter((res) => res.status === 200);
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    for (const res of ipnResponses) {
      expect([200, 409]).toContain(res.status);
    }

    const transactions = await ctx.prisma.paymentTransaction.findMany({
      where: { reservationId },
    });
    expect(transactions).toHaveLength(1);
    expect(transactions[0].status).toBe(PaymentStatus.SUCCESS);
    expect(transactions[0].gatewayTransId).toBe('sepay-tx-001');
    expect(Number(transactions[0].amount)).toBe(300000);

    const reservation = await ctx.prisma.reservation.findUnique({
      where: { id: reservationId },
    });
    expect(reservation?.status).toBe(ReservationStatus.CONFIRMED);
  });
});
