import { BadRequestException, Logger, UnauthorizedException } from '@nestjs/common';
import { PaymentStatus, Prisma, ReservationStatus, RestaurantTableStatus, Role } from '@prisma/client';
import {
  cancelStaleAwaitingReservationsInTx,
  dispatchReservationStatusSideEffects,
  extractAssignTableIds,
  extractRequestedTableIds,
  ReservationStatusSideEffectDeps,
  ReservationWithUserPayload,
  validateAssignedTablesInTx,
  validateSelectedTablesForBooking,
} from './reservation-lifecycle.helper';
import { ReservationAvailabilityService } from '../services/reservation-availability.service';
import { TableLockService } from 'src/modules/tables/services/table-lock.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

const user: ICurrentUser = {
  id: 'user-1',
  email: 'u@foodhub.vn',
  role: Role.USER,
  branchId: null,
};

const staff: ICurrentUser = {
  id: 'staff-1',
  email: 's@foodhub.vn',
  role: Role.STAFF,
  branchId: 'branch-1',
};

describe('reservation-lifecycle.helper', () => {
  it('extracts and deduplicates requested/assigned table IDs and enforces max limit', () => {
    expect(extractRequestedTableIds({ tableIds: ['t1', 't1', 't2'] })).toEqual(['t1', 't2']);
    expect(extractRequestedTableIds({ tableId: 't1' })).toEqual(['t1']);
    expect(() =>
      extractRequestedTableIds({ tableIds: ['t1', 't2', 't3', 't4', 't5', 't6'] }),
    ).toThrow(BadRequestException);

    expect(extractAssignTableIds({})).toBeNull();
    expect(extractAssignTableIds({ tableId: 't2' })).toEqual(['t2']);
    expect(() =>
      extractAssignTableIds({ tableIds: ['t1', 't2', 't3', 't4', 't5', 't6'] }),
    ).toThrow(BadRequestException);
  });

  describe('validateSelectedTablesForBooking', () => {
    const branchTables = [
      { id: 't1', tableNumber: 'B01', tableTypeId: 'tt-4', tableType: { capacity: 4 } },
      { id: 't2', tableNumber: 'B02', tableTypeId: 'tt-2', tableType: { capacity: 2 } },
    ];
    const baseDto = {
      branchId: 'branch-1',
      customerName: 'A',
      customerPhone: '0901234567',
      guestCount: 4,
      reservationDate: '2026-12-21',
      reservationTime: '18:00',
    };

    it('rejects unknown table, unauthenticated selection, insufficient seats, and expired lock', async () => {
      const lockService = { getLockOwner: jest.fn().mockResolvedValue('user-1') };

      await expect(
        validateSelectedTablesForBooking(
          branchTables,
          ['missing'],
          baseDto,
          user,
          lockService as unknown as TableLockService,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        validateSelectedTablesForBooking(
          branchTables,
          ['t1'],
          baseDto,
          undefined,
          lockService as unknown as TableLockService,
        ),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        validateSelectedTablesForBooking(
          branchTables,
          ['t2'],
          baseDto,
          user,
          lockService as unknown as TableLockService,
        ),
      ).rejects.toThrow(BadRequestException);

      lockService.getLockOwner.mockResolvedValueOnce('other-user');
      await expect(
        validateSelectedTablesForBooking(
          branchTables,
          ['t1'],
          baseDto,
          user,
          lockService as unknown as TableLockService,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns selected tables when all checks and locks pass', async () => {
      const lockService = { getLockOwner: jest.fn().mockResolvedValue('user-1') };
      const selected = await validateSelectedTablesForBooking(
        branchTables,
        ['t1'],
        baseDto,
        user,
        lockService as unknown as TableLockService,
      );
      expect(selected).toEqual([branchTables[0]]);
    });
  });

  it('auto-cancels stale AWAITING_PAYMENT reservations and expires their pending payments', async () => {
    const tx = {
      reservation: {
        findMany: jest.fn().mockResolvedValue([{ id: 'stale-1' }, { id: 'stale-2' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      paymentTransaction: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };

    await cancelStaleAwaitingReservationsInTx(
      tx as unknown as Prisma.TransactionClient,
      'branch-1',
      'user-1',
    );

    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['stale-1', 'stale-2'] } },
      data: {
        status: ReservationStatus.CANCELLED,
        cancelledReason: 'Khách hàng tạo phiên đặt bàn mới.',
      },
    });
    expect(tx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: { reservationId: { in: ['stale-1', 'stale-2'] }, status: PaymentStatus.PENDING },
      data: { status: PaymentStatus.EXPIRED },
    });

    tx.reservation.findMany.mockResolvedValueOnce([]);
    tx.reservation.updateMany.mockClear();
    await cancelStaleAwaitingReservationsInTx(
      tx as unknown as Prisma.TransactionClient,
      'branch-1',
      'user-1',
    );
    expect(tx.reservation.updateMany).not.toHaveBeenCalled();
  });

  it('validates assigned tables against branch ownership, maintenance status, and overlapping reservations', async () => {
    const tx = {
      restaurantTable: {
        findMany: jest.fn().mockResolvedValueOnce([{ id: 't1', tableNumber: 'B01' }]),
      },
    };
    const availability = {
      getActiveReservations: jest.fn().mockResolvedValue([]),
      filterOverlapping: jest.fn().mockReturnValue([]),
    };
    const reservation = {
      id: 'res-1',
      branchId: 'branch-1',
      reservationDate: new Date('2026-12-21T00:00:00.000Z'),
      reservationTime: '18:00',
      slotDurationMinutes: 90,
    };

    await expect(
      validateAssignedTablesInTx(
        tx as unknown as Prisma.TransactionClient,
        availability as unknown as ReservationAvailabilityService,
        reservation,
        ['t1', 't2'],
      ),
    ).rejects.toThrow(BadRequestException);

    tx.restaurantTable.findMany.mockResolvedValueOnce([{ id: 't1', tableNumber: 'B01' }]);
    availability.filterOverlapping.mockReturnValueOnce([
      { id: 'res-other', tableId: 't1', reservationTables: [{ tableId: 't1' }] },
    ]);
    await expect(
      validateAssignedTablesInTx(
        tx as unknown as Prisma.TransactionClient,
        availability as unknown as ReservationAvailabilityService,
        reservation,
        ['t1'],
      ),
    ).rejects.toThrow('trùng khung giờ');

    tx.restaurantTable.findMany.mockResolvedValueOnce([{ id: 't1', tableNumber: 'B01' }]);
    availability.filterOverlapping.mockReturnValueOnce([
      { id: 'res-1', tableId: 't1', reservationTables: [{ tableId: 't1' }] },
    ]);
    await expect(
      validateAssignedTablesInTx(
        tx as unknown as Prisma.TransactionClient,
        availability as unknown as ReservationAvailabilityService,
        reservation,
        ['t1'],
      ),
    ).resolves.toBeUndefined();
  });

  it('dispatches side effects for SEATED, COMPLETED and NO_SHOW statuses', async () => {
    const onReservationNoShow = jest.fn().mockResolvedValue(undefined);
    const updateTablesStatusBatch = jest.fn().mockResolvedValue(undefined);
    const ensureInvoiceForSeatedReservation = jest.fn().mockResolvedValue(undefined);
    const closeOrFinalizeReservationInvoices = jest.fn().mockResolvedValue(undefined);
    const notifyReservationUpdated = jest.fn();

    const deps = {
      notificationsService: {
        onReservationConfirmed: jest.fn().mockResolvedValue(undefined),
        onReservationCancelledByStaff: jest.fn().mockResolvedValue(undefined),
        onReservationNoShow,
        isEmailCategoryEnabled: jest.fn().mockResolvedValue(false),
      },
      mailService: { sendReservationConfirmedEmail: jest.fn().mockResolvedValue(undefined) },
      tablesService: { updateTablesStatusBatch },
      dineInService: {
        ensureInvoiceForSeatedReservation,
        closeOrFinalizeReservationInvoices,
      },
      tablesGateway: { notifyReservationUpdated },
      logger: { error: jest.fn() } as unknown as Logger,
    } as unknown as ReservationStatusSideEffectDeps;

    const updated = {
      id: 'res-1',
      reservationCode: 'RES-1',
      branchId: 'branch-1',
      customerName: 'A',
      customerEmail: 'a@test.vn',
      reservationDate: new Date('2026-12-21T00:00:00.000Z'),
      reservationTime: '18:00',
      guestCount: 4,
      userId: 'user-1',
      orders: [],
      reservationTables: [],
      branch: { id: 'branch-1', name: 'Q1' },
      table: { tableNumber: 'B01', floor: 1 },
    } as unknown as ReservationWithUserPayload;

    await dispatchReservationStatusSideEffects(deps, {
      previousStatus: ReservationStatus.CONFIRMED,
      branchId: 'branch-1',
      customerName: 'A',
      reservationCode: 'RES-1',
      dto: { status: ReservationStatus.SEATED },
      updated,
      targetTableIds: ['t1'],
      primaryTableId: 't1',
      user: staff,
    });
    expect(updateTablesStatusBatch).toHaveBeenCalledWith(
      'branch-1',
      ['t1'],
      expect.objectContaining({ status: RestaurantTableStatus.OCCUPIED }),
      staff,
    );
    expect(ensureInvoiceForSeatedReservation).toHaveBeenCalledWith('t1', 'res-1');

    await dispatchReservationStatusSideEffects(deps, {
      previousStatus: ReservationStatus.SEATED,
      branchId: 'branch-1',
      customerName: 'A',
      reservationCode: 'RES-1',
      dto: { status: ReservationStatus.COMPLETED },
      updated,
      targetTableIds: ['t1'],
      primaryTableId: 't1',
      user: staff,
    });
    expect(closeOrFinalizeReservationInvoices).toHaveBeenCalledWith('res-1', 'COMPLETED');

    await dispatchReservationStatusSideEffects(deps, {
      previousStatus: ReservationStatus.CONFIRMED,
      branchId: 'branch-1',
      customerName: 'A',
      reservationCode: 'RES-1',
      dto: { status: ReservationStatus.NO_SHOW },
      updated,
      targetTableIds: ['t1'],
      primaryTableId: 't1',
      user: staff,
    });
    expect(onReservationNoShow).toHaveBeenCalledTimes(1);
    expect(notifyReservationUpdated).toHaveBeenCalledTimes(3);
  });
});
