import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { InvoiceStatus, KitchenItemStatus, PickupOrderStatus, Role } from '@prisma/client';
import type { ICurrentUser } from 'src/core/common/interfaces/current-user.interface';
import { TablesGateway } from 'src/gateway/tables.gateway';
import { NotificationsService } from 'src/modules/notifications/services/notifications.service';
import { PickupOrdersService } from 'src/modules/pickup-orders/services/pickup-orders.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { KitchenService } from './kitchen.service';

const kitchenUser: ICurrentUser = {
  id: 'k1',
  email: 'k@test.com',
  role: Role.KITCHEN,
  branchId: 'branch-1',
};

const adminNoBranch: ICurrentUser = {
  id: 'a1',
  email: 'a@test.com',
  role: Role.ADMIN,
  branchId: null,
};

describe('KitchenService (KDS Queue, Item Lifecycle & Branch Scope)', () => {
  const mockPrisma = {
    orderBatch: { findMany: jest.fn(), findUnique: jest.fn() },
    pickupOrder: { findMany: jest.fn() },
    orderItem: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  };
  const mockGateway = { notifyKitchenItemStatusChanged: jest.fn() };
  const mockPickupService = { updatePickupOrderStatus: jest.fn() };
  const mockNotifications = {
    onKitchenItemReady: jest.fn().mockResolvedValue(undefined),
    onKitchenItemCancelled: jest.fn().mockResolvedValue(undefined),
  };

  let service: KitchenService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new KitchenService(
      mockPrisma as unknown as PrismaService,
      mockGateway as unknown as TablesGateway,
      mockPickupService as unknown as PickupOrdersService,
      mockNotifications as unknown as NotificationsService,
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

    const res = await service.getKitchenQueue({ branchId: 'branch-other' }, kitchenUser);

    expect(res.branchId).toBe('branch-1');
    expect(res.summary).toEqual({
      queuedCount: 1,
      preparingCount: 1,
      readyCount: 2,
      totalActive: 4,
    });
    expect(mockPrisma.pickupOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          branchId: 'branch-1',
          status: {
            in: [
              PickupOrderStatus.CONFIRMED,
              PickupOrderStatus.PREPARING,
              PickupOrderStatus.READY,
            ],
          },
        },
        orderBy: [{ pickupDate: 'asc' }, { pickupTime: 'asc' }, { createdAt: 'asc' }],
      }),
    );

    await expect(service.getKitchenQueue({}, adminNoBranch)).rejects.toThrow(BadRequestException);
  });

  it('throws NotFoundException and ForbiddenException on invalid item or cross-branch access', async () => {
    mockPrisma.orderItem.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.updateOrderItemStatus(
        'missing',
        { status: KitchenItemStatus.PREPARING },
        kitchenUser,
      ),
    ).rejects.toThrow(NotFoundException);

    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i1',
      status: KitchenItemStatus.QUEUED,
      batch: { branchId: 'branch-2', tableId: 't1', invoice: {}, table: {} },
    });
    await expect(
      service.updateOrderItemStatus('i1', { status: KitchenItemStatus.PREPARING }, kitchenUser),
    ).rejects.toThrow(ForbiddenException);
  });

  it('blocks status transition on already SERVED/CANCELLED dish and notifies when READY or CANCELLED', async () => {
    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i1',
      status: KitchenItemStatus.SERVED,
      batch: { branchId: 'branch-1', tableId: 't1', invoice: {}, table: {} },
    });
    await expect(
      service.updateOrderItemStatus('i1', { status: KitchenItemStatus.PREPARING }, kitchenUser),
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
      kitchenUser,
    );
    expect(updated.status).toBe(KitchenItemStatus.READY);
    expect(mockGateway.notifyKitchenItemStatusChanged).toHaveBeenCalledTimes(1);
    expect(mockNotifications.onKitchenItemReady).toHaveBeenCalledTimes(1);

    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i3',
      status: KitchenItemStatus.QUEUED,
      batch: {
        branchId: 'branch-1',
        tableId: 't1',
        table: { tableNumber: 'B101' },
      },
      menuItem: { name: 'Canh Chua' },
    });
    mockPrisma.orderItem.update.mockResolvedValueOnce({
      id: 'i3',
      status: KitchenItemStatus.CANCELLED,
      batch: { table: { tableNumber: 'B101' } },
      menuItem: { name: 'Canh Chua' },
    });

    const cancelled = await service.updateOrderItemStatus(
      'i3',
      { status: KitchenItemStatus.CANCELLED, cancelledReason: 'Hết cá' },
      kitchenUser,
    );
    expect(cancelled.status).toBe(KitchenItemStatus.CANCELLED);
    expect(mockNotifications.onKitchenItemCancelled).toHaveBeenCalledTimes(1);
  });

  it('rejects skipping, backward, and self status transitions on items (#85)', async () => {
    const baseItem = {
      id: 'i-trans',
      batch: {
        branchId: 'branch-1',
        tableId: 't1',
        table: { tableNumber: 'B101' },
      },
      menuItem: { name: 'Gỏi Cuốn' },
    };

    const invalidCases: Array<[KitchenItemStatus, KitchenItemStatus]> = [
      [KitchenItemStatus.QUEUED, KitchenItemStatus.SERVED],
      [KitchenItemStatus.QUEUED, KitchenItemStatus.READY],
      [KitchenItemStatus.QUEUED, KitchenItemStatus.QUEUED],
      [KitchenItemStatus.PREPARING, KitchenItemStatus.QUEUED],
      [KitchenItemStatus.READY, KitchenItemStatus.QUEUED],
      [KitchenItemStatus.READY, KitchenItemStatus.PREPARING],
    ];

    for (const [from, to] of invalidCases) {
      mockPrisma.orderItem.findUnique.mockResolvedValueOnce({ ...baseItem, status: from });
      await expect(
        service.updateOrderItemStatus('i-trans', { status: to }, kitchenUser),
      ).rejects.toThrow(BadRequestException);
    }
    expect(mockPrisma.orderItem.update).not.toHaveBeenCalled();
  });

  it('updates mixed-status batch only for eligible source statuses and rejects ineligible batches (#85)', async () => {
    mockPrisma.orderBatch.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.updateOrderBatchStatus('missing', { status: KitchenItemStatus.READY }, kitchenUser),
    ).rejects.toThrow(NotFoundException);

    mockPrisma.orderBatch.findUnique.mockResolvedValueOnce({
      id: 'b1',
      branchId: 'branch-2',
      tableId: 't1',
      batchNumber: 1,
      table: { tableNumber: 'B201' },
      items: [{ id: 'i1', status: KitchenItemStatus.PREPARING }],
    });
    await expect(
      service.updateOrderBatchStatus('b1', { status: KitchenItemStatus.READY }, kitchenUser),
    ).rejects.toThrow(ForbiddenException);

    mockPrisma.orderBatch.findUnique.mockResolvedValueOnce({
      id: 'b1',
      branchId: 'branch-1',
      tableId: 't1',
      batchNumber: 1,
      table: { tableNumber: 'B101' },
      items: [
        { id: 'i1', status: KitchenItemStatus.QUEUED },
        { id: 'i2', status: KitchenItemStatus.SERVED },
      ],
    });
    await expect(
      service.updateOrderBatchStatus('b1', { status: KitchenItemStatus.READY }, kitchenUser),
    ).rejects.toThrow(BadRequestException);

    mockPrisma.orderBatch.findUnique.mockResolvedValueOnce({
      id: 'b1',
      branchId: 'branch-1',
      tableId: 't1',
      batchNumber: 1,
      table: { tableNumber: 'B101' },
      items: [{ id: 'i1', status: KitchenItemStatus.READY }],
    });
    await expect(
      service.updateOrderBatchStatus('b1', { status: KitchenItemStatus.QUEUED }, kitchenUser),
    ).rejects.toThrow(BadRequestException);

    mockPrisma.orderBatch.findUnique
      .mockResolvedValueOnce({
        id: 'b1',
        branchId: 'branch-1',
        tableId: 't1',
        batchNumber: 1,
        table: { tableNumber: 'B101' },
        items: [
          { id: 'i1', status: KitchenItemStatus.PREPARING },
          { id: 'i2', status: KitchenItemStatus.QUEUED },
          { id: 'i3', status: KitchenItemStatus.SERVED },
        ],
      })
      .mockResolvedValueOnce({
        id: 'b1',
        table: { id: 't1', tableNumber: 'B101', floor: 1 },
        items: [
          { id: 'i1', status: KitchenItemStatus.READY },
          { id: 'i2', status: KitchenItemStatus.QUEUED },
          { id: 'i3', status: KitchenItemStatus.SERVED },
        ],
      });
    mockPrisma.orderItem.updateMany.mockResolvedValueOnce({ count: 1 });

    const updatedBatch = await service.updateOrderBatchStatus(
      'b1',
      { status: KitchenItemStatus.READY },
      kitchenUser,
    );
    expect(updatedBatch?.id).toBe('b1');
    const batchUpdateCall = mockPrisma.orderItem.updateMany.mock.calls[0] as [
      { where: { batchId: string; status: { in: KitchenItemStatus[] } } },
    ];
    expect(batchUpdateCall[0].where).toEqual({
      batchId: 'b1',
      status: { in: [KitchenItemStatus.PREPARING] },
    });
    expect(mockGateway.notifyKitchenItemStatusChanged).toHaveBeenCalledTimes(1);
    expect(mockNotifications.onKitchenItemReady).toHaveBeenCalledTimes(1);

    mockPickupService.updatePickupOrderStatus.mockResolvedValueOnce({
      id: 'p1',
      status: PickupOrderStatus.READY,
    });
    const pickupRes = await service.updatePickupOrderStatus(
      'p1',
      PickupOrderStatus.READY,
      kitchenUser,
    );
    expect(pickupRes.status).toBe(PickupOrderStatus.READY);
    expect(mockPickupService.updatePickupOrderStatus).toHaveBeenCalledWith(
      'p1',
      { status: PickupOrderStatus.READY },
      kitchenUser,
    );
  });

  it('blocks kitchen item and batch updates when the parent invoice is already PAID or CANCELLED', async () => {
    mockPrisma.orderItem.findUnique.mockResolvedValueOnce({
      id: 'i-closed',
      status: KitchenItemStatus.QUEUED,
      batch: {
        branchId: 'branch-1',
        tableId: 't1',
        table: { tableNumber: 'B101' },
        invoice: { id: 'inv-1', status: InvoiceStatus.PAID },
      },
      menuItem: { name: 'Phở Bò' },
    });
    await expect(
      service.updateOrderItemStatus('i-closed', { status: KitchenItemStatus.PREPARING }, kitchenUser),
    ).rejects.toThrow(BadRequestException);

    mockPrisma.orderBatch.findUnique.mockResolvedValueOnce({
      id: 'b-closed',
      branchId: 'branch-1',
      tableId: 't1',
      batchNumber: 1,
      table: { tableNumber: 'B101' },
      invoice: { id: 'inv-2', status: InvoiceStatus.CANCELLED },
      items: [{ id: 'i1', status: KitchenItemStatus.QUEUED }],
    });
    await expect(
      service.updateOrderBatchStatus('b-closed', { status: KitchenItemStatus.PREPARING }, kitchenUser),
    ).rejects.toThrow(BadRequestException);

    expect(mockPrisma.orderItem.update).not.toHaveBeenCalled();
    expect(mockPrisma.orderItem.updateMany).not.toHaveBeenCalled();
  });
});
