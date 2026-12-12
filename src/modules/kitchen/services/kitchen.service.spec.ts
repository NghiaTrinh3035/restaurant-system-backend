import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { KitchenItemStatus, PickupOrderStatus, Role } from '@prisma/client';
import { KitchenService } from './kitchen.service';

describe('KitchenService (KDS Queue, Item Lifecycle & Branch Scope)', () => {
  const mockPrisma = {
    orderBatch: { findMany: jest.fn() },
    pickupOrder: { findMany: jest.fn() },
    orderItem: { findUnique: jest.fn(), update: jest.fn() },
  };
  const mockGateway = { notifyKitchenItemStatusChanged: jest.fn() };
  const mockPickupService = { updateStatus: jest.fn() };
  const mockNotifications = { onKitchenItemReady: jest.fn().mockResolvedValue(undefined) };

  let service: KitchenService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new KitchenService(
      mockPrisma as never,
      mockGateway as never,
      mockPickupService as never,
      mockNotifications as never,
    );
  });

  it('aggregates KDS queue counts from dine-in batches and pickup orders for scoped branch', async () => {
    mockPrisma.orderBatch.findMany.mockResolvedValue([
      {
        id: 'b1',
        items: [
          { id: 'i1', status: KitchenItemStatus.QUEUED },
          { id: 'i2', status: KitchenItemStatus.PREPARING },
        ],
      },
    ]);
    mockPrisma.pickupOrder.findMany.mockResolvedValue([
      {
        id: 'p1',
        status: PickupOrderStatus.READY,
        items: [{ id: 'pi1' }, { id: 'pi2' }],
      },
    ]);

    const res = await service.getKitchenQueue(
      { branchId: 'branch-other' },
      { id: 'k1', email: 'k@test.com', role: Role.KITCHEN, branchId: 'branch-1' } as never,
    );

    expect(res.branchId).toBe('branch-1');
    expect(res.summary).toEqual({
      queuedCount: 1,
      preparingCount: 1,
      readyCount: 2,
      totalActive: 4,
    });
  });

  it('throws NotFoundException and ForbiddenException on invalid item or cross-branch access', async () => {
    mockPrisma.orderItem.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.updateOrderItemStatus(
        'missing',
        { status: KitchenItemStatus.PREPARING },
        { id: 'k1', role: Role.KITCHEN, branchId: 'branch-1' } as never,
      ),
    ).rejects.toThrow(NotFoundException);

    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i1',
      status: KitchenItemStatus.QUEUED,
      batch: { branchId: 'branch-2', tableId: 't1', invoice: {}, table: {} },
    });
    await expect(
      service.updateOrderItemStatus(
        'i1',
        { status: KitchenItemStatus.PREPARING },
        { id: 'k1', role: Role.KITCHEN, branchId: 'branch-1' } as never,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks status transition on already SERVED/CANCELLED dish and notifies when READY', async () => {
    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i1',
      status: KitchenItemStatus.SERVED,
      batch: { branchId: 'branch-1', tableId: 't1', invoice: {}, table: {} },
    });
    await expect(
      service.updateOrderItemStatus(
        'i1',
        { status: KitchenItemStatus.PREPARING },
        { id: 'k1', role: Role.KITCHEN, branchId: 'branch-1' } as never,
      ),
    ).rejects.toThrow(BadRequestException);

    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i2',
      status: KitchenItemStatus.PREPARING,
      readyAt: null,
      batch: {
        branchId: 'branch-1',
        tableId: 't1',
        invoiceId: 'inv-1',
        table: { tableNumber: 'B101' },
      },
      menuItem: { name: 'Bò Lúc Lắc' },
    });
    mockPrisma.orderItem.update.mockResolvedValueOnce({
      id: 'i2',
      status: KitchenItemStatus.READY,
      batch: { table: { tableNumber: 'B101' } },
      menuItem: { name: 'Bò Lúc Lắc' },
    });

    const updated = await service.updateOrderItemStatus(
      'i2',
      { status: KitchenItemStatus.READY },
      { id: 'k1', role: Role.KITCHEN, branchId: 'branch-1' } as never,
    );

    expect(updated.status).toBe(KitchenItemStatus.READY);
    expect(mockGateway.notifyKitchenItemStatusChanged).toHaveBeenCalledTimes(1);
    expect(mockNotifications.onKitchenItemReady).toHaveBeenCalledTimes(1);
  });
});
