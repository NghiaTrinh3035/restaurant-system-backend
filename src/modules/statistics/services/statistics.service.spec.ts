import { BadRequestException } from '@nestjs/common';
import { InvoiceStatus, PaymentPurpose, PickupOrderStatus } from '@prisma/client';
import { StatisticsService } from './statistics.service';

describe('StatisticsService (Admin Revenue Statistics)', () => {
  const mockPrisma = {
    invoice: { findMany: jest.fn() },
    paymentTransaction: { findMany: jest.fn() },
    pickupOrder: { findMany: jest.fn() },
    orderItem: { findMany: jest.fn() },
    pickupOrderItem: { findMany: jest.fn() },
  };

  const mockRedis = {
    get: jest.fn(),
    set: jest.fn(),
  };

  let service: StatisticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new StatisticsService(mockPrisma as never, mockRedis as never);
  });

  it('rejects invalid ISO date or inverted date range (fromDate > toDate)', async () => {
    await expect(
      service.getRevenueStatistics({ fromDate: '2026-02-30', toDate: '2026-03-01' }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.getRevenueStatistics({ fromDate: '2026-12-15', toDate: '2026-12-01' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns cached revenue statistics directly on Redis hit', async () => {
    const cachedPayload = { summary: { totalRevenue: 999000 } };
    mockRedis.get.mockResolvedValue(JSON.stringify(cachedPayload));

    const result = await service.getRevenueStatistics({
      fromDate: '2026-12-01',
      toDate: '2026-12-12',
    });

    expect(result).toEqual(cachedPayload);
    expect(mockPrisma.invoice.findMany).not.toHaveBeenCalled();
  });

  it('aggregates dine-in invoices, uninvoiced deposits, pickup orders and top items on cache miss', async () => {
    mockRedis.get.mockResolvedValue(null);
    mockRedis.set.mockResolvedValue('OK');

    const eventAt = new Date('2026-12-10T10:00:00.000Z');
    const prevAt = new Date('2026-11-28T10:00:00.000Z');

    // Current period vs Previous period calls
    mockPrisma.invoice.findMany
      .mockResolvedValueOnce([
        {
          id: 'inv-1',
          branchId: 'b1',
          finalAmount: 500000,
          paymentMethod: 'MOMO',
          closedAt: eventAt,
          createdAt: eventAt,
          branch: { id: 'b1', name: 'Chi nhánh Thủ Đức' },
          reservation: { payments: [{ amount: 200000, provider: 'SEPAY' }, { amount: 300000, provider: 'MOMO' }] },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'inv-prev',
          branchId: 'b1',
          finalAmount: 250000,
          paymentMethod: 'CASH',
          closedAt: prevAt,
          createdAt: prevAt,
          branch: { id: 'b1', name: 'Chi nhánh Thủ Đức' },
          reservation: null,
        },
      ]);

    mockPrisma.paymentTransaction.findMany
      .mockResolvedValueOnce([
        {
          id: 'tx-dep',
          amount: 100000,
          provider: 'SEPAY',
          paidAt: eventAt,
          createdAt: eventAt,
          reservation: { branchId: 'b1', branch: { id: 'b1', name: 'Chi nhánh Thủ Đức' } },
        },
      ])
      .mockResolvedValueOnce([]);

    mockPrisma.pickupOrder.findMany
      .mockResolvedValueOnce([
        {
          id: 'pu-1',
          branchId: 'b1',
          totalAmount: 150000,
          status: PickupOrderStatus.COMPLETED,
          updatedAt: eventAt,
          branch: { id: 'b1', name: 'Chi nhánh Thủ Đức' },
          payments: [],
        },
      ])
      .mockResolvedValueOnce([]);

    mockPrisma.orderItem.findMany.mockResolvedValue([
      {
        menuItemId: 'm1',
        quantity: 3,
        subtotal: 450000,
        menuItem: { name: 'Lẩu Hải Sản', imageUrl: null, category: { name: 'Lẩu' } },
      },
    ]);
    mockPrisma.pickupOrderItem.findMany.mockResolvedValue([
      {
        menuItemId: 'm1',
        quantity: 1,
        subtotal: 150000,
        menuItem: { name: 'Lẩu Hải Sản', imageUrl: null, category: { name: 'Lẩu' } },
      },
    ]);

    const res = await service.getRevenueStatistics({
      fromDate: '2026-12-01',
      toDate: '2026-12-12',
      groupBy: 'day',
    });

    expect(res.summary.dineInRevenue).toBe(500000);
    expect(res.summary.depositRevenue).toBe(100000);
    expect(res.summary.pickupRevenue).toBe(150000);
    expect(res.summary.totalRevenue).toBe(750000);
    expect(res.summary.previousPeriodRevenue).toBe(250000);
    expect(res.summary.growthPercent).toBe(200);
    expect(res.byBranch[0]).toEqual(
      expect.objectContaining({ branchId: 'b1', revenue: 750000, sharePercent: 100 }),
    );
    expect(res.topItems[0]).toEqual(
      expect.objectContaining({ menuItemId: 'm1', totalQuantity: 4, totalRevenue: 600000 }),
    );
    expect(mockRedis.set).toHaveBeenCalled();
  });
});
