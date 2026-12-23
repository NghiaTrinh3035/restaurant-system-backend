import {
  InvoiceStatus,
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  ReservationStatus,
  RestaurantTableStatus,
} from '@prisma/client';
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

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
}

describe('End-to-end reservation flow & branch RBAC (real PostgreSQL + Redis)', () => {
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

  it('completes reserve with deposit -> IPN -> QR check-in -> dine-in order -> settle bill deducting deposit', async () => {
    const sepaySecret = process.env.SEPAY_SECRET_KEY;
    if (!sepaySecret) {
      throw new Error('SEPAY_SECRET_KEY is required for end-to-end payment flow.');
    }

    const tableLockService = ctx.app.get(TableLockService);
    const slot = {
      branchId: fixtures.branchA.id,
      tableId: fixtures.tableA1.id,
      date: bookingDate,
      time: '18:00',
    };
    const lockResult = await tableLockService.lockTable(slot, {
      id: fixtures.customer1.id,
      email: fixtures.customer1.email,
    });
    expect(lockResult.success).toBe(true);

    const server = ctx.app.getHttpServer();

    const reserveRes = await request(server)
      .post('/api/reservations')
      .set('Authorization', `Bearer ${fixtures.customer1.token}`)
      .set('X-Forwarded-For', '10.2.0.1')
      .send({
        branchId: fixtures.branchA.id,
        tableId: fixtures.tableA1.id,
        customerName: 'End To End Guest',
        customerPhone: '0901112223',
        customerEmail: fixtures.customer1.email,
        guestCount: 4,
        reservationDate: bookingDate,
        reservationTime: '18:00',
        preOrders: [{ menuItemId: fixtures.menuItem1.id, quantity: 2 }],
        paymentProvider: PaymentProvider.SEPAY,
      });

    expect(reserveRes.status).toBe(201);
    const reserveBody = reserveRes.body as ApiEnvelope<{
      id: string;
      reservationCode: string;
      status: ReservationStatus;
      payment: { transactionCode: string; amount: number };
      payUrl: string;
    }>;
    const reservationId = reserveBody.data.id;
    const reservationCode = reserveBody.data.reservationCode;
    const depositTxCode = reserveBody.data.payment.transactionCode;
    expect(reserveBody.data.status).toBe(ReservationStatus.AWAITING_PAYMENT);
    expect(reserveBody.data.payment.amount).toBe(300000);
    expect(reserveBody.data.payUrl).toBe(`https://sepay.test/checkout/${depositTxCode}`);

    const ipnRes = await request(server)
      .post('/api/payments/sepay/ipn')
      .set('X-Secret-Key', sepaySecret)
      .set('X-Forwarded-For', '10.2.0.2')
      .send({
        timestamp: Math.floor(Date.now() / 1000),
        notification_type: 'ORDER_PAID',
        order: {
          id: 'e2e-sepay-ord',
          order_invoice_number: depositTxCode,
          order_status: 'CAPTURED',
          order_amount: 300000,
          order_currency: 'VND',
        },
        transaction: {
          transaction_id: 'e2e-sepay-tx',
          transaction_status: 'APPROVED',
          transaction_amount: 300000,
          transaction_currency: 'VND',
        },
      });
    expect(ipnRes.status).toBe(200);
    expect(await tableLockService.getLockOwner(slot)).toBeNull();

    const checkInRes = await request(server)
      .post('/api/reservations/check-in-qr')
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.0.3')
      .send({ reservationCode });

    expect(checkInRes.status).toBe(200);
    const checkInBody = checkInRes.body as ApiEnvelope<{ status: ReservationStatus }>;
    expect(checkInBody.data.status).toBe(ReservationStatus.SEATED);

    const addOrderRes = await request(server)
      .post(`/api/dine-in/tables/${fixtures.tableA1.id}/orders`)
      .set('X-Forwarded-For', '10.2.0.4')
      .send({
        items: [{ menuItemId: fixtures.menuItem2.id, quantity: 3 }],
      });

    expect(addOrderRes.status).toBe(201);
    const addOrderBody = addOrderRes.body as ApiEnvelope<{
      batch: { batchNumber: number };
      updatedInvoice: { subtotal: string; finalAmount: string };
    }>;
    expect(addOrderBody.data.batch.batchNumber).toBe(2);
    expect(Number(addOrderBody.data.updatedInvoice.finalAmount)).toBe(450000);

    const billBeforeRes = await request(server)
      .get(`/api/reservations/${reservationId}/bill`)
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.0.5');

    expect(billBeforeRes.status).toBe(200);
    const billBefore = (
      billBeforeRes.body as ApiEnvelope<{
        totalFoodAmount: number;
        depositAmount: number;
        remainingAmount: number;
        isSettled: boolean;
      }>
    ).data;
    expect(billBefore.totalFoodAmount).toBe(450000);
    expect(billBefore.depositAmount).toBe(300000);
    expect(billBefore.remainingAmount).toBe(150000);
    expect(billBefore.isSettled).toBe(false);

    const blockedSettleRes = await request(server)
      .post(`/api/reservations/${reservationId}/settle`)
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.0.6')
      .send({ paymentMethod: PaymentProvider.CASH, note: 'Unconfirmed unserved items' });

    expect(blockedSettleRes.status).toBe(400);

    const settleRes = await request(server)
      .post(`/api/reservations/${reservationId}/settle`)
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.0.7')
      .send({
        paymentMethod: PaymentProvider.CASH,
        note: 'Paid remaining balance',
        confirmUnservedItems: true,
      });

    expect(settleRes.status).toBe(200);
    const settledBill = (
      settleRes.body as ApiEnvelope<{
        status: ReservationStatus;
        totalFoodAmount: number;
        depositAmount: number;
        settlementAmount: number;
        remainingAmount: number;
        isSettled: boolean;
      }>
    ).data;
    expect(settledBill.status).toBe(ReservationStatus.COMPLETED);
    expect(settledBill.totalFoodAmount).toBe(450000);
    expect(settledBill.depositAmount).toBe(300000);
    expect(settledBill.settlementAmount).toBe(150000);
    expect(settledBill.remainingAmount).toBe(0);
    expect(settledBill.isSettled).toBe(true);

    const [dbReservation, dbTable, dbInvoice, dbPayments] = await Promise.all([
      ctx.prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } }),
      ctx.prisma.restaurantTable.findUniqueOrThrow({
        where: { id: fixtures.tableA1.id },
      }),
      ctx.prisma.invoice.findFirstOrThrow({ where: { reservationId } }),
      ctx.prisma.paymentTransaction.findMany({
        where: { reservationId },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    expect(dbReservation.status).toBe(ReservationStatus.COMPLETED);
    expect(dbTable.status).toBe(RestaurantTableStatus.DIRTY);
    expect(dbInvoice.status).toBe(InvoiceStatus.PAID);
    expect(Number(dbInvoice.finalAmount)).toBe(450000);
    expect(dbPayments).toHaveLength(2);
    expect(dbPayments[0].purpose).toBe(PaymentPurpose.RESERVATION_DEPOSIT);
    expect(dbPayments[0].status).toBe(PaymentStatus.SUCCESS);
    expect(Number(dbPayments[0].amount)).toBe(300000);
    expect(dbPayments[1].purpose).toBe(PaymentPurpose.RESERVATION_SETTLEMENT);
    expect(dbPayments[1].provider).toBe(PaymentProvider.CASH);
    expect(dbPayments[1].status).toBe(PaymentStatus.SUCCESS);
    expect(Number(dbPayments[1].amount)).toBe(150000);
  });

  it('returns HTTP 403 when branch A staff tries to access a branch B reservation', async () => {
    const server = ctx.app.getHttpServer();
    const createRes = await request(server)
      .post('/api/reservations')
      .set('Authorization', `Bearer ${fixtures.customer1.token}`)
      .set('X-Forwarded-For', '10.2.1.1')
      .send({
        branchId: fixtures.branchB.id,
        customerName: 'Branch B Guest',
        customerPhone: '0903334445',
        guestCount: 4,
        reservationDate: bookingDate,
        reservationTime: '18:00',
      });

    expect(createRes.status).toBe(201);
    const branchBReservationId = (createRes.body as ApiEnvelope<{ id: string }>).data.id;

    const getRes = await request(server)
      .get(`/api/reservations/${branchBReservationId}`)
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.1.2');
    expect(getRes.status).toBe(403);

    const patchRes = await request(server)
      .patch(`/api/reservations/${branchBReservationId}/status`)
      .set('Authorization', `Bearer ${fixtures.staffA.token}`)
      .set('X-Forwarded-For', '10.2.1.3')
      .send({ status: ReservationStatus.CONFIRMED });
    expect(patchRes.status).toBe(403);
  });
});
