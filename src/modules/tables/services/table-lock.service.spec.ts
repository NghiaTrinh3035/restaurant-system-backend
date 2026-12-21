import { NotFoundException } from '@nestjs/common';
import { RestaurantBranchStatus, RestaurantTableStatus, Role } from '@prisma/client';
import type Redis from 'ioredis';
import * as reservationHelper from 'src/modules/reservations/helpers/reservation.helper';
import { PrismaService } from 'src/prisma/prisma.service';
import { TableLockService } from './table-lock.service';

describe('TableLockService (Real-time Redis Lock & Anti-Collision)', () => {
  const mockPrisma = {
    restaurantBranch: { findUnique: jest.fn() },
    restaurantTable: { findMany: jest.fn(), findFirst: jest.fn() },
    reservation: { findMany: jest.fn() },
  };

  const mockPipeline = {
    del: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    sadd: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    srem: jest.fn().mockReturnThis(),
    ttl: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };

  const mockRedis = {
    smembers: jest.fn().mockResolvedValue([]),
    mget: jest.fn().mockResolvedValue([]),
    scan: jest.fn().mockResolvedValue(['0', []]),
    eval: jest.fn(),
    get: jest.fn(),
    srem: jest.fn(),
    pipeline: jest.fn(() => mockPipeline),
  };

  let service: TableLockService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(reservationHelper, 'getLocalNow').mockReturnValue({
      date: '2026-12-12',
      minutes: 12 * 60,
    });
    service = new TableLockService(
      mockPrisma as unknown as PrismaService,
      mockRedis as unknown as Redis,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws NotFoundException when searching tables of inactive or missing branch', async () => {
    mockPrisma.restaurantBranch.findUnique.mockResolvedValue(null);
    mockPrisma.restaurantTable.findMany.mockResolvedValue([]);
    mockPrisma.reservation.findMany.mockResolvedValue([]);

    await expect(
      service.searchAvailableTables({
        branchId: 'b-missing',
        date: '2026-12-12',
        time: '19:00',
        partySize: 4,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('marks overlapping reservations and Redis lock ownership accurately in searchAvailableTables', async () => {
    mockPrisma.restaurantBranch.findUnique.mockResolvedValue({
      id: 'b1',
      status: RestaurantBranchStatus.ACTIVE,
      slotDurationMinutes: 90,
    });
    mockPrisma.restaurantTable.findMany.mockResolvedValue([
      { id: 't1', tableNumber: 'B101', floor: 1, status: RestaurantTableStatus.AVAILABLE },
      { id: 't2', tableNumber: 'B102', floor: 1, status: RestaurantTableStatus.AVAILABLE },
    ]);
    mockPrisma.reservation.findMany.mockResolvedValue([
      {
        tableId: 't2',
        reservationTables: [],
        reservationTime: '18:30',
        slotDurationMinutes: 90,
      },
    ]);

    const lockKeyT1 = 'table:lock:b1:t1:2026-12-12:19:00';
    mockRedis.smembers.mockResolvedValueOnce([lockKeyT1]);
    mockRedis.mget.mockResolvedValueOnce([
      JSON.stringify({
        tableId: 't1',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'user-me',
        userEmail: 'me@test.com',
        lockedAt: '2026-12-12T10:00:00Z',
        expiresAt: '2026-12-12T10:10:00Z',
      }),
    ]);
    mockPipeline.exec.mockResolvedValueOnce([[null, 420]]);

    const res = await service.searchAvailableTables(
      {
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        partySize: 2,
      },
      'user-me',
    );

    expect(res).toHaveLength(2);
    expect(res[0].lockStatus).toEqual({ isLocked: true, lockedByMe: true, expiresIn: 420 });
    expect(res[0].isReserved).toBe(false);
    expect(res[0].isOccupiedNow).toBe(false);
    expect(res[1].isReserved).toBe(true);
    expect(res[1].isOccupiedNow).toBe(false);
  });

  it('marks OCCUPIED tables near now with isOccupiedNow=true and isReserved=true', async () => {
    mockPrisma.restaurantBranch.findUnique.mockResolvedValue({
      id: 'b1',
      status: RestaurantBranchStatus.ACTIVE,
      slotDurationMinutes: 90,
    });
    mockPrisma.restaurantTable.findMany.mockResolvedValue([
      { id: 't1', tableNumber: 'B101', floor: 1, status: RestaurantTableStatus.OCCUPIED },
      { id: 't2', tableNumber: 'B102', floor: 1, status: RestaurantTableStatus.AVAILABLE },
    ]);
    mockPrisma.reservation.findMany.mockResolvedValue([]);
    mockRedis.smembers.mockResolvedValueOnce([]);

    const res = await service.searchAvailableTables({
      branchId: 'b1',
      date: '2026-12-12',
      time: '13:00',
      partySize: 2,
    });

    expect(res[0].isReserved).toBe(true);
    expect(res[0].isOccupiedNow).toBe(true);
    expect(res[1].isReserved).toBe(false);
    expect(res[1].isOccupiedNow).toBe(false);
  });

  it('rejects locking a past time slot or DIRTY/MAINTENANCE/reserved table', async () => {
    const pastResult = await service.lockTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '11:30' },
      { id: 'u1', email: 'u1@test.com' },
    );
    expect(pastResult.success).toBe(false);

    mockPrisma.restaurantTable.findFirst.mockResolvedValue({
      id: 't1',
      tableNumber: 'B101',
      status: RestaurantTableStatus.DIRTY,
      branch: { slotDurationMinutes: 90, status: RestaurantBranchStatus.ACTIVE },
    });
    mockPrisma.reservation.findMany.mockResolvedValue([]);

    const dirtyResult = await service.lockTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      { id: 'u1', email: 'u1@test.com' },
    );
    expect(dirtyResult.success).toBe(false);
    expect(dirtyResult.reason).toContain('dọn dẹp');
  });

  it('enforces Lua atomic anti-collision (LOCKED_BY_OTHER, MAX_TABLES_REACHED, and OK)', async () => {
    mockPrisma.restaurantTable.findFirst.mockResolvedValue({
      id: 't1',
      tableNumber: 'B101',
      status: RestaurantTableStatus.AVAILABLE,
      branch: { slotDurationMinutes: 90, status: RestaurantBranchStatus.ACTIVE },
    });
    mockPrisma.reservation.findMany.mockResolvedValue([]);

    mockRedis.eval.mockResolvedValueOnce(JSON.stringify({ status: 'LOCKED_BY_OTHER', released: [] }));
    const blocked = await service.lockTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      { id: 'u2', email: 'u2@test.com' },
    );
    expect(blocked.success).toBe(false);
    expect(blocked.reason).toContain('khách hàng khác');

    mockRedis.eval.mockResolvedValueOnce(
      JSON.stringify({ status: 'MAX_TABLES_REACHED', released: [] }),
    );
    const maxExceeded = await service.lockTable(
      { branchId: 'b1', tableId: 't6', date: '2026-12-12', time: '19:00' },
      { id: 'u2', email: 'u2@test.com' },
    );
    expect(maxExceeded.success).toBe(false);
    expect(maxExceeded.reason).toContain('tối đa 5 bàn');

    mockRedis.eval.mockResolvedValueOnce(JSON.stringify({ status: 'OK', released: [] }));
    const ok = await service.lockTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      { id: 'u2', email: 'u2@test.com' },
    );
    expect(ok.success).toBe(true);
    expect(ok.lockInfo?.lockedBy).toBe('u2');
  });

  it('prevents unauthorized customer from unlocking another user lock while permitting owner/staff', async () => {
    mockRedis.get.mockResolvedValue(
      JSON.stringify({
        tableId: 't1',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'owner-1',
        userEmail: 'o@test.com',
        lockedAt: '2026-12-12T10:00:00Z',
        expiresAt: '2026-12-12T10:10:00Z',
      }),
    );

    const denied = await service.releaseTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      { id: 'other-user', role: Role.USER },
    );
    expect(denied.success).toBe(false);

    const allowed = await service.releaseTable(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      { id: 'staff-1', role: Role.STAFF },
    );
    expect(allowed.success).toBe(true);
    expect(mockPipeline.exec).toHaveBeenCalled();
  });

  it('extends only locks owned by the requesting user and skips another user lock', async () => {
    mockRedis.mget.mockResolvedValueOnce([
      JSON.stringify({
        tableId: 't1',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'owner-1',
        userEmail: 'o@test.com',
        lockedAt: '2026-12-12T10:00:00Z',
        expiresAt: '2026-12-12T10:10:00Z',
      }),
      JSON.stringify({
        tableId: 't2',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'other-user',
        userEmail: 'x@test.com',
        lockedAt: '2026-12-12T10:00:00Z',
        expiresAt: '2026-12-12T10:10:00Z',
      }),
    ]);

    await service.extendSlotLocks('b1', ['t1', 't2'], '2026-12-12', '19:00', 'owner-1', 900);
    expect(mockPipeline.set).toHaveBeenCalledTimes(1);
    expect(mockPipeline.expire).toHaveBeenCalledTimes(2);
    expect(mockPipeline.exec).toHaveBeenCalledTimes(1);

    mockPipeline.set.mockClear();
    mockPipeline.exec.mockClear();
    mockRedis.mget.mockResolvedValueOnce([
      JSON.stringify({
        tableId: 't2',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'other-user',
      }),
    ]);
    await service.extendSlotLocks('b1', ['t2'], '2026-12-12', '19:00', 'owner-1', 900);
    expect(mockPipeline.set).not.toHaveBeenCalled();
    expect(mockPipeline.exec).not.toHaveBeenCalled();
  });

  it('consumes and releases slot locks cleanly and returns lock owner', async () => {
    const ownerLock = JSON.stringify({
      tableId: 't1',
      branchId: 'b1',
      date: '2026-12-12',
      time: '19:00',
      lockedBy: 'owner-1',
    });

    mockRedis.get.mockResolvedValueOnce(ownerLock);
    expect(
      await service.getLockOwner({ branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' }),
    ).toBe('owner-1');

    mockRedis.get.mockResolvedValueOnce(ownerLock);
    await service.consumeLock(
      { branchId: 'b1', tableId: 't1', date: '2026-12-12', time: '19:00' },
      'owner-1',
    );
    expect(mockPipeline.del).toHaveBeenCalledTimes(1);

    mockRedis.mget.mockResolvedValueOnce([ownerLock]);
    await service.consumeSlotLocks('b1', ['t1'], '2026-12-12', '19:00', 'other-user');
    expect(mockPipeline.del).toHaveBeenCalledTimes(1);

    mockRedis.mget.mockResolvedValueOnce([ownerLock]);
    const released = await service.releaseSlotLocksByIds('b1', ['t1'], '2026-12-12', '19:00');
    expect(released).toHaveLength(1);
    expect(mockPipeline.del).toHaveBeenCalledTimes(2);
  });

  it('falls back to SCAN in getActiveLocks without branch/date index and prunes stale keys', async () => {
    mockRedis.scan.mockResolvedValueOnce(['0', ['table:lock:b1:t1:2026-12-12:19:00']]);
    mockRedis.mget.mockResolvedValueOnce([
      JSON.stringify({
        tableId: 't1',
        branchId: 'b1',
        date: '2026-12-12',
        time: '19:00',
        lockedBy: 'u1',
      }),
    ]);
    mockPipeline.exec.mockResolvedValueOnce([[null, 300]]);

    const active = await service.getActiveLocks();
    expect(active).toHaveLength(1);
    expect(active[0].ttl).toBe(300);

    mockRedis.smembers.mockResolvedValueOnce(['table:lock:b1:t1:2026-12-12:19:00']);
    mockRedis.mget.mockResolvedValueOnce([null]);
    mockPipeline.exec.mockResolvedValueOnce([[null, -2]]);
    const cleaned = await service.getActiveLocks('b1', '2026-12-12');
    expect(cleaned).toEqual([]);
    expect(mockRedis.srem).toHaveBeenCalledWith(
      'table:lock-index:b1:2026-12-12',
      'table:lock:b1:t1:2026-12-12:19:00',
    );
  });
});
