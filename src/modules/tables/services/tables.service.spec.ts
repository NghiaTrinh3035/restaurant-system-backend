import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  InvoiceStatus,
  Prisma,
  ReservationStatus,
  RestaurantTableStatus,
  Role,
} from '@prisma/client';
import type Redis from 'ioredis';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import * as reservationHelper from 'src/modules/reservations/helpers/reservation.helper';
import { PrismaService } from 'src/prisma/prisma.service';
import { TableLockService } from './table-lock.service';
import { TablesService } from './tables.service';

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

const createService = () => {
  const tx = {
    restaurantTable: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    reservation: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };

  const prisma = {
    $transaction: jest.fn((cb: (client: typeof tx) => unknown) => Promise.resolve(cb(tx))),
    restaurantBranch: {
      findUnique: jest.fn(),
    },
    tableType: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    restaurantTable: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    reservation: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  const redisPipeline = {
    hset: jest.fn().mockReturnThis(),
    hdel: jest.fn().mockReturnThis(),
    srem: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };

  const redisClient = {
    set: jest.fn().mockResolvedValue(null),
    hgetall: jest.fn().mockResolvedValue({}),
    hset: jest.fn().mockResolvedValue(1),
    hdel: jest.fn().mockResolvedValue(1),
    srem: jest.fn().mockResolvedValue(1),
    pipeline: jest.fn(() => redisPipeline),
  };

  const tablesGateway = {
    notifyTableStatusChanged: jest.fn(),
    notifyTableInvoiceClosed: jest.fn(),
    notifyReservationUpdated: jest.fn(),
  };

  const tableLockService = {
    getActiveLocks: jest.fn().mockResolvedValue([]),
  };

  const notificationsService = {
    onReservationAutoCompleted: jest.fn().mockResolvedValue(undefined),
  };

  const configService = {
    get: jest.fn(),
  };

  const service = new TablesService(
    prisma as unknown as PrismaService,
    redisClient as unknown as Redis,
    tablesGateway as unknown as TablesGateway,
    tableLockService as unknown as TableLockService,
    notificationsService as unknown as NotificationsService,
    configService as unknown as ConfigService,
  );

    return {
      service,
      prisma,
      tx,
      redisClient,
      redisPipeline,
      tablesGateway,
      tableLockService,
      notificationsService,
    };
};

describe('TablesService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('validates branch and tableType existence on single, bulk create, and update', async () => {
    const { service, prisma } = createService();

    prisma.restaurantBranch.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.createRestaurantTable({
        branchId: 'missing-branch',
        tableTypeId: 'tt-1',
        tableNumber: 'F1-01',
        floor: 1,
      }),
    ).rejects.toThrow(NotFoundException);

    prisma.restaurantBranch.findUnique.mockResolvedValueOnce({ id: 'branch-1' });
    prisma.tableType.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.bulkCreateRestaurantTables({
        branchId: 'branch-1',
        tableTypeId: 'missing-tt',
        floor: 1,
        quantity: 2,
      }),
    ).rejects.toThrow(NotFoundException);

    prisma.restaurantBranch.findUnique.mockResolvedValueOnce({ id: 'branch-1' });
    prisma.tableType.findUnique.mockResolvedValueOnce({ id: 'tt-1' });
    prisma.restaurantTable.create.mockResolvedValueOnce({ id: 't-1', tableNumber: 'F1-01' });
    const created = await service.createRestaurantTable({
      branchId: 'branch-1',
      tableTypeId: 'tt-1',
      tableNumber: 'F1-01',
      floor: 1,
    });
    expect(created.id).toBe('t-1');

    prisma.restaurantTable.findUnique.mockResolvedValueOnce({
      id: 't-1',
      branchId: 'branch-1',
      tableTypeId: 'tt-1',
      tableNumber: 'F1-01',
    });
    prisma.restaurantBranch.findUnique.mockResolvedValueOnce({ id: 'branch-2' });
    prisma.tableType.findUnique.mockResolvedValueOnce({ id: 'tt-2' });
    prisma.restaurantTable.update.mockResolvedValueOnce({
      id: 't-1',
      branchId: 'branch-2',
      tableTypeId: 'tt-2',
      tableNumber: 'F1-01',
    });
    const updated = await service.updateRestaurantTable('t-1', {
      branchId: 'branch-2',
      tableTypeId: 'tt-2',
    });
    expect(updated.branchId).toBe('branch-2');
  });

  it('rejects duplicate table numbers on create and bulk create', async () => {
    const { service, prisma } = createService();
    prisma.restaurantBranch.findUnique.mockResolvedValue({ id: 'branch-1' });
    prisma.tableType.findUnique.mockResolvedValue({ id: 'tt-1' });

    prisma.restaurantTable.findFirst.mockResolvedValueOnce({ id: 'dup-1' });
    await expect(
      service.createRestaurantTable({
        branchId: 'branch-1',
        tableTypeId: 'tt-1',
        tableNumber: 'F1-01',
        floor: 1,
      }),
    ).rejects.toThrow(ConflictException);

    prisma.restaurantTable.findMany.mockResolvedValueOnce([{ tableNumber: 'F1-01' }]);
    await expect(
      service.bulkCreateRestaurantTables({
        branchId: 'branch-1',
        tableTypeId: 'tt-1',
        floor: 1,
        quantity: 2,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('handles table type CRUD and paginated table queries', async () => {
    const { service, prisma } = createService();
    prisma.tableType.create.mockResolvedValueOnce({ id: 'tt-1', name: 'Bàn 4', capacity: 4 });
    expect((await service.createTableType({ name: 'Bàn 4', capacity: 4 })).id).toBe('tt-1');

    prisma.tableType.findUnique.mockResolvedValueOnce(null);
    await expect(service.getTableTypeById('missing')).rejects.toThrow(NotFoundException);

    prisma.tableType.findMany.mockResolvedValueOnce([{ id: 'tt-1', name: 'Bàn 4', capacity: 4 }]);
    prisma.tableType.count.mockResolvedValueOnce(1);
    const pagedTypes = await service.getTableTypes({ page: 1, limit: 5, search: 'Bàn', capacity: 4 });
    expect('meta' in pagedTypes && pagedTypes.meta.totalItems).toBe(1);

    prisma.restaurantTable.findMany.mockResolvedValueOnce([
      {
        id: 't-1',
        branchId: 'branch-1',
        tableNumber: 'F1-01',
        floor: 1,
        status: RestaurantTableStatus.AVAILABLE,
        tableType: { id: 'tt-1', name: 'Bàn 4', capacity: 4 },
      },
    ]);
    prisma.restaurantTable.count.mockResolvedValueOnce(1);
    const pagedTables = await service.getRestaurantTables(
      { page: 1, limit: 10, floor: 1, status: RestaurantTableStatus.AVAILABLE, search: 'F1' },
      staffUser,
    );
    expect('meta' in pagedTables && pagedTables.meta.totalItems).toBe(1);
  });

  it('updates single table status, syncs Redis and notifies gateway while blocking cross-branch access', async () => {
    const { service, prisma, redisPipeline, tablesGateway } = createService();
    prisma.restaurantTable.findUnique.mockResolvedValue({
      id: 't-1',
      branchId: 'branch-1',
      tableNumber: 'F1-01',
      status: RestaurantTableStatus.OCCUPIED,
    });

    await expect(
      service.updateTableStatus('t-1', { status: RestaurantTableStatus.DIRTY }, otherBranchStaff),
    ).rejects.toThrow(ForbiddenException);

    prisma.restaurantTable.update.mockResolvedValueOnce({
      id: 't-1',
      branchId: 'branch-1',
      tableNumber: 'F1-01',
      status: RestaurantTableStatus.DIRTY,
    });
    const res = await service.updateTableStatus(
      't-1',
      { status: RestaurantTableStatus.DIRTY, note: 'Cần dọn' },
      staffUser,
    );
    expect(res.status).toBe(RestaurantTableStatus.DIRTY);
    expect(redisPipeline.hset).toHaveBeenCalledTimes(1);
    expect(tablesGateway.notifyTableStatusChanged).toHaveBeenCalledTimes(1);
  });

  it('performs bulk status updates and bulk clean while enforcing branch access', async () => {
    const { service, prisma, tx, tablesGateway } = createService();

    await expect(
      service.updateTablesStatusBatch(
        'branch-1',
        ['t-1'],
        { status: RestaurantTableStatus.OCCUPIED },
        otherBranchStaff,
      ),
    ).rejects.toThrow(ForbiddenException);

    tx.restaurantTable.findMany.mockResolvedValueOnce([
      { id: 't-1', tableNumber: 'F1-01' },
      { id: 't-2', tableNumber: 'F1-02' },
    ]);
    const updatedCount = await service.updateTablesStatusBatch(
      'branch-1',
      ['t-1', 't-2'],
      { status: RestaurantTableStatus.AVAILABLE },
      staffUser,
      RestaurantTableStatus.OCCUPIED,
    );
    expect(updatedCount).toBe(2);
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledTimes(1);

    await expect(
      service.bulkCleanTables('branch-1', {}, otherBranchStaff),
    ).rejects.toThrow(ForbiddenException);

    prisma.restaurantTable.findMany.mockResolvedValueOnce([]);
    const emptyClean = await service.bulkCleanTables('branch-1', {}, staffUser);
    expect(emptyClean.count).toBe(0);

    prisma.restaurantTable.findMany.mockResolvedValueOnce([
      { id: 't-1', tableNumber: 'F1-01' },
    ]);
    const cleaned = await service.bulkCleanTables(
      'branch-1',
      { tableIds: ['t-1'], note: 'Đã dọn' },
      staffUser,
    );
    expect(cleaned.count).toBe(1);
    expect(tablesGateway.notifyTableStatusChanged).toHaveBeenCalled();
  });

  it('auto-expires overdue seated reservations, sets tables DIRTY and closes open invoices', async () => {
    jest.spyOn(reservationHelper, 'getLocalNow').mockReturnValue({
      date: '2026-12-20',
      minutes: 21 * 60,
    });
    const { service, prisma, tx, redisClient, tablesGateway, notificationsService } =
      createService();

    prisma.reservation.findMany.mockResolvedValueOnce([
      {
        id: 'res-exp-1',
        branchId: 'branch-1',
        reservationCode: 'RES-EXP-1',
        reservationDate: new Date('2026-12-20T00:00:00.000Z'),
        reservationTime: '18:00',
        slotDurationMinutes: 90,
        status: ReservationStatus.SEATED,
        table: { id: 't-1', tableNumber: 'F1-01', status: RestaurantTableStatus.OCCUPIED },
        reservationTables: [],
      },
    ]);
    tx.invoice.findMany.mockResolvedValueOnce([
      {
        id: 'inv-1',
        branchId: 'branch-1',
        tableId: 't-1',
        invoiceCode: 'INV-1',
        finalAmount: new Prisma.Decimal(250000),
        paymentMethod: null,
        batches: [{ id: 'b1' }],
      },
    ]);
    tx.reservation.findUnique.mockResolvedValueOnce({
      id: 'res-exp-1',
      branchId: 'branch-1',
      reservationCode: 'RES-EXP-1',
      status: ReservationStatus.COMPLETED,
    });

    await service.checkAndAutoExpireSeatedTables('branch-1');

    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['t-1'] }, status: RestaurantTableStatus.OCCUPIED },
      }),
    );
    const invoiceUpdateCall = tx.invoice.updateMany.mock.calls[0] as [
      { data: { status: InvoiceStatus; paymentMethod?: string } },
    ];
    expect(invoiceUpdateCall[0].data).toMatchObject({
      status: InvoiceStatus.PAID,
      paymentMethod: 'CASH',
    });
    expect(redisClient.hset).toHaveBeenCalledTimes(1);
    expect(tablesGateway.notifyTableInvoiceClosed).toHaveBeenCalledTimes(1);
    expect(notificationsService.onReservationAutoCompleted).toHaveBeenCalledTimes(1);
  });

  it('loads active reservations via shared helper for turnover stats and branch table realtime enrichment', async () => {
    const { service, prisma } = createService();
    const sampleTable = {
      id: 't-1',
      branchId: 'branch-1',
      tableNumber: 'F1-01',
      floor: 1,
      status: RestaurantTableStatus.AVAILABLE,
      tableType: { id: 'tt-1', name: 'Bàn 4', capacity: 4 },
    };
    prisma.restaurantTable.findMany.mockResolvedValue([sampleTable]);

    const stats = await service.getTableTurnoverStats('branch-1', staffUser);
    expect(stats.branchId).toBe('branch-1');
    const firstCallArgs = prisma.reservation.findMany.mock.calls[0] as [
      { where: { branchId?: string } },
    ];
    expect(firstCallArgs[0].where.branchId).toBe('branch-1');

    const enriched = await service.getRestaurantTablesByBranch('branch-1', staffUser);
    expect(enriched).toHaveLength(1);
    expect(prisma.reservation.findMany).toHaveBeenCalledTimes(2);

    await expect(
      service.getRestaurantTablesByBranch('branch-1', otherBranchStaff),
    ).rejects.toThrow(ForbiddenException);
  });
});
