import { NotFoundException } from '@nestjs/common';
import { RestaurantTableStatus, Role } from '@prisma/client';
import type Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { TablesService } from './tables.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { TableLockService } from './table-lock.service';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';

describe('TablesService (refactored helpers)', () => {
  const staffUser: ICurrentUser = {
    id: 'staff-1',
    email: 'staff@foodhub.vn',
    role: Role.STAFF,
    branchId: 'branch-1',
  };

  const createService = () => {
    const prisma = {
      restaurantBranch: {
        findUnique: jest.fn(),
      },
      tableType: {
        findUnique: jest.fn(),
      },
      restaurantTable: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        create: jest.fn(),
        createMany: jest.fn(),
        update: jest.fn(),
      },
      reservation: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    const redisClient = {
      set: jest.fn().mockResolvedValue(null),
      hgetall: jest.fn().mockResolvedValue({}),
    };

    const tableLockService = {
      getActiveLocks: jest.fn().mockResolvedValue([]),
    };

    const service = new TablesService(
      prisma as unknown as PrismaService,
      redisClient as unknown as Redis,
      {} as unknown as TablesGateway,
      tableLockService as unknown as TableLockService,
      {} as unknown as NotificationsService,
      {} as unknown as ConfigService,
    );

    return { service, prisma, redisClient, tableLockService };
  };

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
  });
});
