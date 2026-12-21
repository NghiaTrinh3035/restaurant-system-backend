import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PaymentProvider,
  PaymentPurpose,
  PaymentStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
  Role,
} from '@prisma/client';
import { ReservationsService } from './reservations.service';
import { ReservationAvailabilityService } from './reservation-availability.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { TablesService } from 'src/modules/tables/services/tables.service';
import { MailService } from 'src/mail/mail.service';
import { DineInService } from 'src/modules/dine-in/services/dine-in.service';
import { PaymentsService } from 'src/modules/payments/services/payments.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { signReservationQrCode } from '../helpers/reservation-qr.helper';
import { addDaysToDateString, getLocalNow, toDateOnly } from '../helpers/reservation.helper';

const futureDate = addDaysToDateString(getLocalNow().date, 2);
const pastDate = addDaysToDateString(getLocalNow().date, -1);

const customerUser: ICurrentUser = {
  id: 'user-1',
  email: 'customer@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

const otherCustomer: ICurrentUser = {
  id: 'user-2',
  email: 'other@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

const staffUser: ICurrentUser = {
  id: 'staff-1',
  email: 'staff@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-1',
};

const otherBranchStaff: ICurrentUser = {
  id: 'staff-2',
  email: 'staff2@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-2',
};

const kitchenUser: ICurrentUser = {
  id: 'kitchen-1',
  email: 'kitchen@foodhub.vn',
  role: Role.KITCHEN,
  branchId: 'branch-1',
};

const adminUser: ICurrentUser = {
  id: 'admin-1',
  email: 'admin@foodhub.vn',
  role: Role.ADMIN,
  branchId: null,
};

function makeBranchContext(tables = [
  {
    id: 'table-1',
    tableNumber: 'B01',
    tableTypeId: 'tt-4',
    status: RestaurantTableStatus.AVAILABLE,
    isActive: true,
    tableType: { id: 'tt-4', name: 'Bàn 4', capacity: 4 },
  },
]) {
  return {
    id: 'branch-1',
    name: 'FoodHub Q1',
    phone: '0909123456',
    openingTime: '08:00',
    closingTime: '22:00',
    slotDurationMinutes: 90,
    operatingHours: [],
    tables,
  };
}

function makeReservationRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    reservationCode: 'RES-20261221-ABCD',
    branchId: 'branch-1',
    userId: customerUser.id,
    tableId: 'table-1',
    tableTypeId: 'tt-4',
    customerName: 'Nguyen Van A',
    customerPhone: '0901234567',
    customerEmail: 'customer@foodhub.vn',
    guestCount: 4,
    reservationDate: toDateOnly(futureDate),
    reservationTime: '18:00',
    slotDurationMinutes: 90,
    status: ReservationStatus.PENDING,
    branch: { id: 'branch-1', name: 'FoodHub Q1', phone: '0909123456', streetAddress: '123 Le Loi' },
    table: { id: 'table-1', tableNumber: 'B01', floor: 1 },
    reservationTables: [{ tableId: 'table-1', table: { id: 'table-1', tableNumber: 'B01', floor: 1, tableType: { capacity: 4 } } }],
    orders: [],
    invoices: [],
    payments: [],
    user: { email: 'customer@foodhub.vn', fullName: 'Nguyen Van A' },
    ...overrides,
  };
}

function createHarness() {
  const tx = {
    reservation: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'res-new-1' }),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    reservationOrder: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    paymentTransaction: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    restaurantTable: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  const prisma = {
    $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    branchMenuItem: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    reservation: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentTransaction: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };

  const availability = {
    getBranchContext: jest.fn().mockResolvedValue(makeBranchContext()),
    validateBookingTime: jest.fn().mockReturnValue({
      isOpen: true,
      openTime: '08:00',
      closeTime: '22:00',
      slotDuration: 90,
    }),
    getActiveReservations: jest.fn().mockResolvedValue([]),
    filterOverlapping: jest.fn().mockReturnValue([]),
    countRemainingTables: jest.fn().mockReturnValue(2),
  };

  const tableLockService = {
    getLockOwner: jest.fn().mockResolvedValue(customerUser.id),
    consumeSlotLocks: jest.fn().mockResolvedValue(undefined),
    extendSlotLocks: jest.fn().mockResolvedValue(undefined),
  };

  const tablesGateway = {
    notifyTablesReserved: jest.fn(),
    notifyReservationCreated: jest.fn(),
    notifyReservationUpdated: jest.fn(),
  };

  const tablesService = {
    updateTablesStatusBatch: jest.fn().mockResolvedValue(undefined),
  };

  const mailService = {
    sendReservationConfirmedEmail: jest.fn().mockResolvedValue(undefined),
  };

  const dineInService = {
    ensureInvoiceForSeatedReservation: jest.fn().mockResolvedValue(undefined),
    closeOrFinalizeReservationInvoices: jest.fn().mockResolvedValue(undefined),
  };

  const paymentsService = {
    createPayment: jest.fn().mockResolvedValue({
      transactionCode: 'MM001',
      payUrl: 'https://momo.test/pay',
    }),
    markRefunded: jest.fn().mockResolvedValue(undefined),
  };

  const notificationsService = {
    onReservationCreated: jest.fn().mockResolvedValue(undefined),
    onReservationConfirmed: jest.fn().mockResolvedValue(undefined),
    onReservationCancelledByCustomer: jest.fn().mockResolvedValue(undefined),
    onReservationCancelledByStaff: jest.fn().mockResolvedValue(undefined),
    onReservationNoShow: jest.fn().mockResolvedValue(undefined),
    onReservationPreOrderUpdated: jest.fn().mockResolvedValue(undefined),
    isEmailCategoryEnabled: jest.fn().mockResolvedValue(true),
  };

  const configService = {
    getOrThrow: jest.fn().mockReturnValue('test-qr-secret'),
    get: jest.fn((key: string) =>
      key === 'BACKEND_PUBLIC_URL' ? 'https://api.foodhub.vn' : undefined,
    ),
  };

  const service = new ReservationsService(
    prisma as unknown as PrismaService,
    availability as unknown as ReservationAvailabilityService,
    tableLockService as unknown as TableLockService,
    tablesGateway as unknown as TablesGateway,
    tablesService as unknown as TablesService,
    mailService as unknown as MailService,
    dineInService as unknown as DineInService,
    paymentsService as unknown as PaymentsService,
    notificationsService as unknown as NotificationsService,
    configService as unknown as ConfigService,
  );

  return {
    service,
    prisma,
    tx,
    availability,
    tableLockService,
    tablesGateway,
    tablesService,
    mailService,
    dineInService,
    paymentsService,
    notificationsService,
    configService,
  };
}

describe('ReservationsService', () => {
  const baseDto = {
    branchId: 'branch-1',
    customerName: 'Nguyen Van A',
    customerPhone: '0901234567',
    customerEmail: 'customer@foodhub.vn',
    guestCount: 4,
    reservationDate: futureDate,
    reservationTime: '18:00',
  };

  describe('createReservation', () => {
    it('creates a reservation successfully and dispatches side effects', async () => {
      const h = createHarness();
      const createdRecord = makeReservationRecord({ id: 'res-new-1' });
      h.prisma.reservation.findUnique.mockResolvedValue(createdRecord);

      const res = await h.service.createReservation(
        { ...baseDto, tableId: 'table-1' },
        customerUser,
      );

      expect(res.id).toBe('res-new-1');
      expect(h.tx.reservation.create).toHaveBeenCalledTimes(1);
      expect(h.tableLockService.consumeSlotLocks).toHaveBeenCalledWith(
        'branch-1',
        ['table-1'],
        futureDate,
        '18:00',
        customerUser.id,
      );
      expect(h.tablesGateway.notifyTablesReserved).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyReservationCreated).toHaveBeenCalledTimes(1);
      expect(h.notificationsService.onReservationCreated).toHaveBeenCalledTimes(1);
    });

    it('rejects when selected table overlaps an existing reservation', async () => {
      const h = createHarness();
      h.availability.filterOverlapping.mockReturnValue([
        {
          id: 'res-existing',
          tableId: 'table-1',
          reservationTables: [{ tableId: 'table-1' }],
          userId: 'other-user',
          customerPhone: '0999888777',
          guestCount: 4,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
      ]);

      await expect(
        h.service.createReservation({ ...baseDto, tableId: 'table-1' }, customerUser),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects duplicate overlapping booking for the same phone or user', async () => {
      const h = createHarness();
      h.availability.filterOverlapping.mockReturnValue([
        {
          id: 'res-dup',
          tableId: null,
          userId: customerUser.id,
          customerPhone: '0901234567',
          guestCount: 2,
          reservationTime: '18:00',
          slotDurationMinutes: 90,
        },
      ]);

      await expect(h.service.createReservation(baseDto, customerUser)).rejects.toThrow(
        'trùng khung giờ',
      );
    });

    it('rejects when branch has no combinable capacity or no remaining slot', async () => {
      const h = createHarness();
      await expect(
        h.service.createReservation({ ...baseDto, guestCount: 20 }, customerUser),
      ).rejects.toThrow(BadRequestException);

      h.availability.countRemainingTables.mockReturnValue(0);
      await expect(h.service.createReservation(baseDto, customerUser)).rejects.toThrow(
        'kín bàn',
      );
    });

    it('rejects when requested table belongs to a different branch', async () => {
      const h = createHarness();
      await expect(
        h.service.createReservation({ ...baseDto, tableId: 'table-other-branch' }, customerUser),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates AWAITING_PAYMENT reservation with online deposit and extends slot locks', async () => {
      const h = createHarness();
      h.prisma.branchMenuItem.findMany.mockResolvedValue([
        {
          menuItemId: 'menu-1',
          priceOverride: 150000,
          menuItem: { name: 'Lẩu Thái', price: 180000 },
        },
      ]);
      h.prisma.reservation.findUnique.mockResolvedValue(
        makeReservationRecord({ id: 'res-new-1', status: ReservationStatus.AWAITING_PAYMENT }),
      );

      const res = await h.service.createReservation(
        {
          ...baseDto,
          tableId: 'table-1',
          preOrders: [{ menuItemId: 'menu-1', quantity: 2 }],
          paymentProvider: PaymentProvider.MOMO,
        },
        customerUser,
        '127.0.0.1',
      );

      const createCall = h.tx.reservation.create.mock.calls[0] as [
        { data: { status: ReservationStatus } },
      ];
      expect(createCall[0].data.status).toBe(ReservationStatus.AWAITING_PAYMENT);
      expect(h.paymentsService.createPayment).toHaveBeenCalledWith(
        {
          provider: PaymentProvider.MOMO,
          purpose: PaymentPurpose.RESERVATION_DEPOSIT,
          reservationId: 'res-new-1',
        },
        customerUser,
        '127.0.0.1',
      );
      expect(h.tableLockService.extendSlotLocks).toHaveBeenCalledWith(
        'branch-1',
        ['table-1'],
        futureDate,
        '18:00',
        customerUser.id,
        900,
      );
      expect(res).toHaveProperty('payUrl', 'https://momo.test/pay');
    });

    it('cancels AWAITING_PAYMENT reservation if deposit initiation fails', async () => {
      const h = createHarness();
      h.prisma.branchMenuItem.findMany.mockResolvedValue([
        {
          menuItemId: 'menu-1',
          priceOverride: null,
          menuItem: { name: 'Lẩu Thái', price: 180000 },
        },
      ]);
      h.prisma.reservation.findUnique.mockResolvedValue(
        makeReservationRecord({ id: 'res-new-1', status: ReservationStatus.AWAITING_PAYMENT }),
      );
      h.paymentsService.createPayment.mockRejectedValue(new BadRequestException('Gateway down'));

      await expect(
        h.service.createReservation(
          {
            ...baseDto,
            preOrders: [{ menuItemId: 'menu-1', quantity: 1 }],
            paymentProvider: PaymentProvider.MOMO,
          },
          customerUser,
        ),
      ).rejects.toThrow('Gateway down');

      const updateManyCall = h.prisma.reservation.updateMany.mock.calls[0] as [
        {
          where: { id: string; status: ReservationStatus };
          data: { status: ReservationStatus };
        },
      ];
      expect(updateManyCall[0].where).toEqual({
        id: 'res-new-1',
        status: ReservationStatus.AWAITING_PAYMENT,
      });
      expect(updateManyCall[0].data.status).toBe(ReservationStatus.CANCELLED);
    });

    it('maps Prisma P2034 and P2028 errors to ConflictException', async () => {
      const h = createHarness();
      h.prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('write conflict', {
          code: 'P2034',
          clientVersion: '6.19.3',
        }),
      );
      await expect(h.service.createReservation(baseDto, customerUser)).rejects.toThrow(
        ConflictException,
      );

      h.prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('tx timeout', {
          code: 'P2028',
          clientVersion: '6.19.3',
        }),
      );
      await expect(h.service.createReservation(baseDto, customerUser)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('getReservations, getMyReservations and getReservationById', () => {
    it('blocks kitchen role and scopes staff/user queries properly', async () => {
      const h = createHarness();
      await expect(h.service.getReservations({}, kitchenUser)).rejects.toThrow(ForbiddenException);

      h.prisma.reservation.findMany.mockResolvedValue([makeReservationRecord()]);
      h.prisma.reservation.count.mockResolvedValue(1);

      const staffRes = await h.service.getReservations(
        { branchId: 'branch-2', search: 'RES', fromDate: futureDate, toDate: futureDate },
        staffUser,
      );
      expect(staffRes.meta.totalItems).toBe(1);
      const staffCall = h.prisma.reservation.findMany.mock.calls[0] as [
        { where: { branchId?: string; status?: unknown } },
      ];
      expect(staffCall[0].where.branchId).toBe('branch-1');
      expect(staffCall[0].where.status).toEqual({ not: ReservationStatus.AWAITING_PAYMENT });

      await h.service.getReservations({ status: ReservationStatus.CONFIRMED }, customerUser);
      const userCall = h.prisma.reservation.findMany.mock.calls[1] as [
        { where: { userId?: string; status?: ReservationStatus } },
      ];
      expect(userCall[0].where.userId).toBe(customerUser.id);
      expect(userCall[0].where.status).toBe(ReservationStatus.CONFIRMED);
    });

    it('returns enriched upcoming and past reservations for current user', async () => {
      const h = createHarness();
      h.prisma.reservation.findMany.mockResolvedValue([makeReservationRecord()]);
      h.prisma.reservation.count.mockResolvedValue(1);

      const upcoming = await h.service.getMyReservations(
        { timeline: 'UPCOMING' as never, page: 1, limit: 5 },
        customerUser,
      );
      expect(upcoming.items[0].canCancel).toBe(true);
      expect(upcoming.items[0].qrCheckInPayload).toContain('RES-20261221-ABCD');
      expect(upcoming.items[0].qrCheckInPayload).not.toContain('0901234567');
      expect(upcoming.items[0].qrImageUrl).toContain(
        'https://api.foodhub.vn/api/reservations/RES-20261221-ABCD/qr.png?sig=',
      );

      await h.service.getMyReservations({ timeline: 'PAST' as never }, customerUser);
      expect(h.prisma.reservation.findMany).toHaveBeenCalledTimes(2);
    });

    it('enforces not found, owner, kitchen and branch checks on getReservationById', async () => {
      const h = createHarness();
      h.prisma.reservation.findFirst.mockResolvedValueOnce(null);
      await expect(h.service.getReservationById('missing', customerUser)).rejects.toThrow(
        NotFoundException,
      );

      h.prisma.reservation.findFirst.mockResolvedValue(makeReservationRecord());
      await expect(
        h.service.getReservationById('11111111-1111-4111-8111-111111111111', kitchenUser),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        h.service.getReservationById('11111111-1111-4111-8111-111111111111', otherCustomer),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        h.service.getReservationById('11111111-1111-4111-8111-111111111111', otherBranchStaff),
      ).rejects.toThrow(ForbiddenException);

      const found = await h.service.getReservationById('RES-20261221-ABCD', adminUser);
      expect(found.reservationCode).toBe('RES-20261221-ABCD');
    });
  });

  describe('cancelReservation', () => {
    it('allows owner to cancel, expires pending payments and calls markRefunded', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.CONFIRMED });
      const cancelled = makeReservationRecord({ status: ReservationStatus.CANCELLED });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.findUnique.mockResolvedValue(cancelled);

      const res = await h.service.cancelReservation(record.id, 'Đổi kế hoạch', customerUser);

      expect(res.status).toBe(ReservationStatus.CANCELLED);
      expect(h.tx.paymentTransaction.updateMany).toHaveBeenCalledWith({
        where: { reservationId: record.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.EXPIRED },
      });
      expect(h.paymentsService.markRefunded).toHaveBeenCalledWith(
        { reservationId: record.id },
        'Đổi kế hoạch',
        h.tx,
      );
      expect(h.notificationsService.onReservationCancelledByCustomer).toHaveBeenCalledTimes(1);
    });

    it('blocks non-owner and disallowed statuses or already-started bookings', async () => {
      const h = createHarness();
      const record = makeReservationRecord();
      h.prisma.reservation.findFirst.mockResolvedValue(record);

      await expect(h.service.cancelReservation(record.id, undefined, otherCustomer)).rejects.toThrow(
        ForbiddenException,
      );

      h.prisma.reservation.findFirst.mockResolvedValue(
        makeReservationRecord({ status: ReservationStatus.SEATED }),
      );
      await expect(h.service.cancelReservation(record.id, undefined, customerUser)).rejects.toThrow(
        BadRequestException,
      );

      h.prisma.reservation.findFirst.mockResolvedValue(
        makeReservationRecord({
          status: ReservationStatus.CONFIRMED,
          reservationDate: toDateOnly(pastDate),
        }),
      );
      await expect(h.service.cancelReservation(record.id, undefined, customerUser)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('notifies customer when staff cancels a reservation', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.PENDING });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.findUnique.mockResolvedValue(
        makeReservationRecord({ status: ReservationStatus.CANCELLED }),
      );

      await h.service.cancelReservation(record.id, undefined, staffUser);
      expect(h.notificationsService.onReservationCancelledByStaff).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateReservationStatus', () => {
    it('performs valid transition to CONFIRMED and triggers confirmation side effects', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.PENDING });
      const confirmed = makeReservationRecord({ status: ReservationStatus.CONFIRMED });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.update.mockResolvedValue(confirmed);

      const res = await h.service.updateReservationStatus(
        record.id,
        { status: ReservationStatus.CONFIRMED },
        staffUser,
      );

      expect(res.status).toBe(ReservationStatus.CONFIRMED);
      expect(h.notificationsService.onReservationConfirmed).toHaveBeenCalledTimes(1);
      expect(h.mailService.sendReservationConfirmedEmail).toHaveBeenCalledTimes(1);
      expect(h.tablesGateway.notifyReservationUpdated).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid transitions and updates on terminal reservations', async () => {
      const h = createHarness();
      h.prisma.reservation.findFirst.mockResolvedValue(
        makeReservationRecord({ status: ReservationStatus.PENDING }),
      );
      await expect(
        h.service.updateReservationStatus(
          '11111111-1111-4111-8111-111111111111',
          { status: ReservationStatus.COMPLETED },
          staffUser,
        ),
      ).rejects.toThrow(BadRequestException);

      h.prisma.reservation.findFirst.mockResolvedValue(
        makeReservationRecord({ status: ReservationStatus.CANCELLED }),
      );
      await expect(
        h.service.updateReservationStatus(
          '11111111-1111-4111-8111-111111111111',
          { status: ReservationStatus.CANCELLED },
          staffUser,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('expires pending payments and refunds when transitioning to CANCELLED', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.CONFIRMED });
      const cancelled = makeReservationRecord({ status: ReservationStatus.CANCELLED });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.update.mockResolvedValue(cancelled);

      await h.service.updateReservationStatus(
        record.id,
        { status: ReservationStatus.CANCELLED, note: 'Hết nguyên liệu' },
        staffUser,
      );

      expect(h.tx.paymentTransaction.updateMany).toHaveBeenCalledWith({
        where: { reservationId: record.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.EXPIRED },
      });
      expect(h.paymentsService.markRefunded).toHaveBeenCalledWith(
        { reservationId: record.id },
        'Hết nguyên liệu',
        h.tx,
      );
      expect(h.dineInService.closeOrFinalizeReservationInvoices).toHaveBeenCalledWith(
        record.id,
        'CANCELLED',
      );
    });

    it('returns ConflictException on claim mismatch or Prisma P2034', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.PENDING });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        h.service.updateReservationStatus(
          record.id,
          { status: ReservationStatus.CONFIRMED },
          staffUser,
        ),
      ).rejects.toThrow(ConflictException);

      h.prisma.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('conflict', {
          code: 'P2034',
          clientVersion: '6.19.3',
        }),
      );
      await expect(
        h.service.updateReservationStatus(
          record.id,
          { status: ReservationStatus.CONFIRMED },
          staffUser,
        ),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('addOrUpdatePreOrders', () => {
    it('rejects out-of-stock/inactive item or item not belonging to branch', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.CONFIRMED });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.prisma.branchMenuItem.findMany.mockResolvedValue([]);

      await expect(
        h.service.addOrUpdatePreOrders(
          record.id,
          [{ menuItemId: 'menu-other-branch', quantity: 1 }],
          customerUser,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects updating pre-orders when seated, cancelled, or deposit already paid', async () => {
      const h = createHarness();
      h.prisma.reservation.findFirst.mockResolvedValueOnce(
        makeReservationRecord({ status: ReservationStatus.SEATED }),
      );
      await expect(
        h.service.addOrUpdatePreOrders('11111111-1111-4111-8111-111111111111', [], customerUser),
      ).rejects.toThrow(BadRequestException);

      h.prisma.reservation.findFirst.mockResolvedValueOnce(
        makeReservationRecord({ status: ReservationStatus.CANCELLED }),
      );
      await expect(
        h.service.addOrUpdatePreOrders('11111111-1111-4111-8111-111111111111', [], customerUser),
      ).rejects.toThrow(BadRequestException);

      h.prisma.reservation.findFirst.mockResolvedValueOnce(
        makeReservationRecord({ status: ReservationStatus.CONFIRMED }),
      );
      h.prisma.paymentTransaction.findFirst.mockResolvedValueOnce({ id: 'pay-1' });
      await expect(
        h.service.addOrUpdatePreOrders('11111111-1111-4111-8111-111111111111', [], customerUser),
      ).rejects.toThrow(BadRequestException);
    });

    it('replaces pre-orders cleanly and returns updated totals', async () => {
      const h = createHarness();
      const record = makeReservationRecord({
        status: ReservationStatus.CONFIRMED,
        orders: [{ id: 'ord-1', menuItemId: 'menu-1', quantity: 2, unitPrice: 120000 }],
      });
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.prisma.branchMenuItem.findMany.mockResolvedValue([
        {
          menuItemId: 'menu-1',
          priceOverride: 120000,
          menuItem: { name: 'Bò né', price: 140000 },
        },
      ]);
      h.prisma.reservation.findUnique.mockResolvedValue(record);

      const res = await h.service.addOrUpdatePreOrders(
        record.id,
        [{ menuItemId: 'menu-1', quantity: 2, note: 'Ít hành' }],
        customerUser,
      );

      expect(h.tx.reservationOrder.deleteMany).toHaveBeenCalledWith({
        where: { reservationId: record.id },
      });
      expect(h.tx.reservationOrder.createMany).toHaveBeenCalledWith({
        data: [
          {
            reservationId: record.id,
            menuItemId: 'menu-1',
            quantity: 2,
            unitPrice: 120000,
            note: 'Ít hành',
          },
        ],
      });
      expect(res.totalEstimatedPrice).toBe(240000);
      expect(h.notificationsService.onReservationPreOrderUpdated).toHaveBeenCalledTimes(1);
    });
  });

  describe('checkInQr', () => {
    it('checks in a valid confirmed reservation to SEATED', async () => {
      const h = createHarness();
      const record = makeReservationRecord({ status: ReservationStatus.CONFIRMED });
      const seated = makeReservationRecord({ status: ReservationStatus.SEATED });
      h.prisma.reservation.findUnique.mockResolvedValue(record);
      h.prisma.reservation.findFirst.mockResolvedValue(record);
      h.tx.reservation.update.mockResolvedValue(seated);

      const res = await h.service.checkInQr(record.reservationCode, staffUser);
      expect(res.status).toBe(ReservationStatus.SEATED);
      expect(h.dineInService.ensureInvoiceForSeatedReservation).toHaveBeenCalledWith(
        'table-1',
        record.id,
      );
    });

    it('throws NotFoundException for non-existent QR code', async () => {
      const h = createHarness();
      h.prisma.reservation.findUnique.mockResolvedValue(null);

      await expect(h.service.checkInQr('RES-MISSING', staffUser)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException for wrong status and ForbiddenException for wrong branch', async () => {
      const h = createHarness();
      h.prisma.reservation.findUnique.mockResolvedValueOnce(
        makeReservationRecord({ status: ReservationStatus.COMPLETED }),
      );
      await expect(h.service.checkInQr('RES-20261221-ABCD', staffUser)).rejects.toThrow(
        BadRequestException,
      );

      const record = makeReservationRecord({
        branchId: 'branch-1',
        status: ReservationStatus.CONFIRMED,
      });
      h.prisma.reservation.findUnique.mockResolvedValueOnce(record);
      h.prisma.reservation.findFirst.mockResolvedValueOnce(record);
      await expect(h.service.checkInQr('RES-20261221-ABCD', otherBranchStaff)).rejects.toThrow(
        ForbiddenException,
      );
    });
  });

  describe('getReservationQrPng', () => {
    it('returns a PNG buffer for a valid HMAC signature', async () => {
      const h = createHarness();
      const sig = signReservationQrCode('RES-20261221-ABCD', 'test-qr-secret');
      h.prisma.reservation.findUnique.mockResolvedValue({
        reservationCode: 'RES-20261221-ABCD',
        branchId: 'branch-1',
      });

      const buffer = await h.service.getReservationQrPng('RES-20261221-ABCD', sig);
      expect(Buffer.isBuffer(buffer)).toBe(true);
      expect(buffer.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    });

    it('rejects invalid signature with ForbiddenException and missing code with NotFoundException', async () => {
      const h = createHarness();
      await expect(
        h.service.getReservationQrPng('RES-20261221-ABCD', 'bad-sig'),
      ).rejects.toThrow(ForbiddenException);

      const sig = signReservationQrCode('RES-MISSING', 'test-qr-secret');
      h.prisma.reservation.findUnique.mockResolvedValue(null);
      await expect(h.service.getReservationQrPng('RES-MISSING', sig)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
