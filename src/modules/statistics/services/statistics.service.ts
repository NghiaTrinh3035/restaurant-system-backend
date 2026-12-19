import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  InvoiceStatus,
  KitchenItemStatus,
  PaymentPurpose,
  PaymentStatus,
  PickupOrderStatus,
} from '@prisma/client';
import type Redis from 'ioredis';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import {
  CACHE_PREFIX,
  CACHE_TTL,
  buildStableCacheKey,
  getCachedJson,
  setCachedJson,
} from 'src/redis/redis-cache.helper';
import { getLocalNow } from 'src/modules/dine-in/helpers/dine-in.helper';
import { QueryRevenueDto, RevenueGroupBy } from '../dto/query-revenue.dto';

export type RevenuePaymentMethod = 'CASH' | 'MOMO' | 'SEPAY' | 'OTHER';

export interface IRevenueTimelinePoint {
  period: string;
  label: string;
  totalRevenue: number;
  dineInRevenue: number;
  pickupRevenue: number;
  depositRevenue: number;
  orderCount: number;
}

export interface IBranchRevenueItem {
  branchId: string;
  branchName: string;
  revenue: number;
  orderCount: number;
  sharePercent: number;
}

export interface IPaymentMethodBreakdownItem {
  method: RevenuePaymentMethod;
  amount: number;
  count: number;
  sharePercent: number;
}

export interface ITopMenuItemStat {
  menuItemId: string;
  name: string;
  imageUrl: string | null;
  categoryName: string;
  totalQuantity: number;
  totalRevenue: number;
}

export interface IRevenueStatisticsResponse {
  range: {
    fromDate: string;
    toDate: string;
    groupBy: RevenueGroupBy;
    branchId: string | null;
  };
  summary: {
    totalRevenue: number;
    dineInRevenue: number;
    pickupRevenue: number;
    depositRevenue: number;
    totalOrders: number;
    averageOrderValue: number;
    previousPeriodRevenue: number;
    growthPercent: number | null;
  };
  timeline: IRevenueTimelinePoint[];
  byBranch: IBranchRevenueItem[];
  byPaymentMethod: IPaymentMethodBreakdownItem[];
  topItems: ITopMenuItemStat[];
}

interface DateWindow {
  fromDate: string;
  toDate: string;
  startUtc: Date;
  endUtc: Date;
  prevFromDate: string;
  prevToDate: string;
  prevStartUtc: Date;
  prevEndUtc: Date;
  groupBy: RevenueGroupBy;
}

const MS_PER_DAY = 86_400_000;
const MAX_RANGE_DAYS = 730;
const RESERVATION_PURPOSES: PaymentPurpose[] = [
  PaymentPurpose.RESERVATION_DEPOSIT,
  PaymentPurpose.RESERVATION_SETTLEMENT,
];

function isValidIsoDate(dateStr: string): boolean {
  const [y, m, d] = dateStr.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

function addDaysToIsoDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return target.toISOString().slice(0, 10);
}

function toUtcRangeStart(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000+07:00`);
}

function toUtcRangeEnd(dateStr: string): Date {
  return new Date(`${dateStr}T23:59:59.999+07:00`);
}

function roundPercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function normalizePaymentMethod(rawMethod: string | null): RevenuePaymentMethod {
  const upper = rawMethod ? rawMethod.trim().toUpperCase() : '';
  if (upper === 'CASH' || upper === 'MOMO' || upper === 'SEPAY') {
    return upper;
  }
  return 'OTHER';
}

function formatPeriodLabel(period: string, groupBy: RevenueGroupBy): string {
  if (groupBy === 'month') {
    const [year, month] = period.split('-');
    return `${month}/${year}`;
  }
  const [, month, day] = period.split('-');
  return `${day}/${month}`;
}

@Injectable()
export class StatisticsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async getRevenueStatistics(query: QueryRevenueDto): Promise<IRevenueStatisticsResponse> {
    const window = this.resolveDateWindow(query);
    const branchId = query.branchId ? query.branchId : null;

    const cacheKey = buildStableCacheKey(CACHE_PREFIX.STATISTICS, {
      fromDate: window.fromDate,
      toDate: window.toDate,
      branchId: branchId ?? 'ALL',
      groupBy: window.groupBy,
    });

    const cached = await getCachedJson<IRevenueStatisticsResponse>(this.redis, cacheKey);
    if (cached) {
      return cached;
    }

    const [currentAggregation, previousAggregation, topItems] = await Promise.all([
      this.aggregateWindowRevenue(window.startUtc, window.endUtc, window, branchId, true),
      this.aggregateWindowRevenue(window.prevStartUtc, window.prevEndUtc, window, branchId, false),
      this.fetchTopMenuItems(window.startUtc, window.endUtc, branchId),
    ]);

    const { totalRevenue, dineInRevenue, pickupRevenue, depositRevenue, totalOrders } =
      currentAggregation.summary;
    const previousPeriodRevenue = previousAggregation.summary.totalRevenue;

    let growthPercent: number | null = null;
    if (previousPeriodRevenue > 0) {
      growthPercent =
        Math.round(((totalRevenue - previousPeriodRevenue) / previousPeriodRevenue) * 1000) / 10;
    }

    const response: IRevenueStatisticsResponse = {
      range: {
        fromDate: window.fromDate,
        toDate: window.toDate,
        groupBy: window.groupBy,
        branchId,
      },
      summary: {
        totalRevenue,
        dineInRevenue,
        pickupRevenue,
        depositRevenue,
        totalOrders,
        averageOrderValue: totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0,
        previousPeriodRevenue,
        growthPercent,
      },
      timeline: currentAggregation.timeline,
      byBranch: currentAggregation.byBranch,
      byPaymentMethod: currentAggregation.byPaymentMethod,
      topItems,
    };

    await setCachedJson(this.redis, cacheKey, response, CACHE_TTL.STATISTICS_SECONDS);
    return response;
  }

  private resolveDateWindow(query: QueryRevenueDto): DateWindow {
    const todayStr = getLocalNow().date;
    const toDate = query.toDate ?? todayStr;
    const fromDate = query.fromDate ?? `${toDate.slice(0, 7)}-01`;
    const groupBy: RevenueGroupBy = query.groupBy ?? 'day';

    if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
      throw new BadRequestException('Ngày thống kê không hợp lệ.');
    }
    if (fromDate > toDate) {
      throw new BadRequestException('fromDate không được lớn hơn toDate.');
    }

    const startUtc = toUtcRangeStart(fromDate);
    const endUtc = toUtcRangeEnd(toDate);
    const totalDays = Math.round((endUtc.getTime() - startUtc.getTime()) / MS_PER_DAY);
    if (totalDays > MAX_RANGE_DAYS) {
      throw new BadRequestException(`Khoảng thời gian thống kê tối đa ${MAX_RANGE_DAYS} ngày.`);
    }

    const prevToDate = addDaysToIsoDate(fromDate, -1);
    const prevFromDate = addDaysToIsoDate(fromDate, -totalDays);

    return {
      fromDate,
      toDate,
      startUtc,
      endUtc,
      prevFromDate,
      prevToDate,
      prevStartUtc: toUtcRangeStart(prevFromDate),
      prevEndUtc: toUtcRangeEnd(prevToDate),
      groupBy,
    };
  }

  private applyRevenueEntry(
    state: {
      dineInRevenue: number;
      pickupRevenue: number;
      depositRevenue: number;
      totalOrders: number;
      timelineMap: Map<string, IRevenueTimelinePoint>;
      branchMap: Map<string, { branchName: string; revenue: number; orderCount: number }>;
      window: DateWindow;
      includeBreakdown: boolean;
    },
    params: {
      eventDate: Date;
      branchId: string;
      branchName: string;
      amount: number;
      channel: 'dineIn' | 'pickup' | 'deposit';
      countOrder: boolean;
    },
  ): void {
    if (params.amount <= 0) return;

    if (params.channel === 'dineIn') state.dineInRevenue += params.amount;
    else if (params.channel === 'pickup') state.pickupRevenue += params.amount;
    else state.depositRevenue += params.amount;

    if (params.countOrder) state.totalOrders += 1;
    if (!state.includeBreakdown) return;

    this.applyTimelineBreakdown(state.timelineMap, state.window.groupBy, params);
    this.applyBranchBreakdown(state.branchMap, params);
  }

  private applyTimelineBreakdown(
    timelineMap: Map<string, IRevenueTimelinePoint>,
    groupBy: DateWindow['groupBy'],
    params: {
      eventDate: Date;
      amount: number;
      channel: 'dineIn' | 'pickup' | 'deposit';
      countOrder: boolean;
    },
  ): void {
    const vnDate = getLocalNow(params.eventDate).date;
    const periodKey = groupBy === 'month' ? vnDate.slice(0, 7) : vnDate;
    const bucket = timelineMap.get(periodKey);
    if (!bucket) return;

    bucket.totalRevenue += params.amount;
    if (params.channel === 'dineIn') bucket.dineInRevenue += params.amount;
    else if (params.channel === 'pickup') bucket.pickupRevenue += params.amount;
    else bucket.depositRevenue += params.amount;
    if (params.countOrder) bucket.orderCount += 1;
  }

  private applyBranchBreakdown(
    branchMap: Map<string, { branchName: string; revenue: number; orderCount: number }>,
    params: { branchId: string; branchName: string; amount: number; countOrder: boolean },
  ): void {
    const existingBranch = branchMap.get(params.branchId);
    if (existingBranch) {
      existingBranch.revenue += params.amount;
      if (params.countOrder) existingBranch.orderCount += 1;
      return;
    }

    branchMap.set(params.branchId, {
      branchName: params.branchName,
      revenue: params.amount,
      orderCount: params.countOrder ? 1 : 0,
    });
  }

  private async aggregateWindowRevenue(
    startUtc: Date,
    endUtc: Date,
    window: DateWindow,
    branchId: string | null,
    includeBreakdown: boolean,
  ) {
    const branchFilter = branchId ? { branchId } : {};

    const [paidInvoices, uninvoicedTx, pickupOrders] = await Promise.all([
      this.prisma.invoice.findMany({
        where: {
          status: InvoiceStatus.PAID,
          ...branchFilter,
          OR: [
            { closedAt: { gte: startUtc, lte: endUtc } },
            { closedAt: null, createdAt: { gte: startUtc, lte: endUtc } },
          ],
        },
        select: {
          id: true,
          branchId: true,
          finalAmount: true,
          paymentMethod: true,
          closedAt: true,
          createdAt: true,
          branch: { select: { id: true, name: true } },
          reservation: {
            select: {
              payments: {
                where: { status: PaymentStatus.SUCCESS },
                select: { amount: true, provider: true },
              },
            },
          },
        },
      }),
      this.prisma.paymentTransaction.findMany({
        where: {
          status: PaymentStatus.SUCCESS,
          purpose: { in: RESERVATION_PURPOSES },
          reservation: {
            ...branchFilter,
            invoices: { none: { status: InvoiceStatus.PAID } },
          },
          OR: [
            { paidAt: { gte: startUtc, lte: endUtc } },
            { paidAt: null, createdAt: { gte: startUtc, lte: endUtc } },
          ],
        },
        select: {
          id: true,
          amount: true,
          provider: true,
          paidAt: true,
          createdAt: true,
          reservation: {
            select: {
              branchId: true,
              branch: { select: { id: true, name: true } },
            },
          },
        },
      }),
      this.prisma.pickupOrder.findMany({
        where: {
          ...branchFilter,
          OR: [
            {
              status: PickupOrderStatus.COMPLETED,
              updatedAt: { gte: startUtc, lte: endUtc },
            },
            {
              payments: {
                some: {
                  status: PaymentStatus.SUCCESS,
                  OR: [
                    { paidAt: { gte: startUtc, lte: endUtc } },
                    { paidAt: null, createdAt: { gte: startUtc, lte: endUtc } },
                  ],
                },
              },
            },
          ],
        },
        select: {
          id: true,
          branchId: true,
          totalAmount: true,
          status: true,
          updatedAt: true,
          branch: { select: { id: true, name: true } },
          payments: {
            where: { status: PaymentStatus.SUCCESS },
            select: { amount: true, provider: true, paidAt: true, createdAt: true },
          },
        },
      }),
    ]);

    const state = {
      dineInRevenue: 0,
      pickupRevenue: 0,
      depositRevenue: 0,
      totalOrders: 0,
      timelineMap: includeBreakdown
        ? this.initTimelineMap(window.fromDate, window.toDate, window.groupBy)
        : new Map<string, IRevenueTimelinePoint>(),
      branchMap: new Map<string, { branchName: string; revenue: number; orderCount: number }>(),
      window,
      includeBreakdown,
    };
    const methodMap = new Map<RevenuePaymentMethod, { amount: number; count: number }>([
      ['CASH', { amount: 0, count: 0 }],
      ['MOMO', { amount: 0, count: 0 }],
      ['SEPAY', { amount: 0, count: 0 }],
      ['OTHER', { amount: 0, count: 0 }],
    ]);

    const addMethodAmount = (method: RevenuePaymentMethod, amount: number) => {
      if (!includeBreakdown || amount <= 0) return;
      const entry = methodMap.get(method)!;
      entry.amount += amount;
      entry.count += 1;
    };

    this.accumulatePaidInvoices(paidInvoices, state, addMethodAmount);
    this.accumulateUninvoicedDeposits(uninvoicedTx, state, addMethodAmount);
    this.accumulatePickupOrders(pickupOrders, startUtc, endUtc, state, addMethodAmount);

    const { dineInRevenue, pickupRevenue, depositRevenue, totalOrders, timelineMap, branchMap } =
      state;
    const totalRevenue = dineInRevenue + pickupRevenue + depositRevenue;
    const byBranch: IBranchRevenueItem[] = Array.from(branchMap.entries())
      .map(([id, item]) => ({
        branchId: id,
        branchName: item.branchName,
        revenue: item.revenue,
        orderCount: item.orderCount,
        sharePercent: roundPercent(item.revenue, totalRevenue),
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const byPaymentMethod: IPaymentMethodBreakdownItem[] = Array.from(methodMap.entries())
      .filter(([method, val]) => method !== 'OTHER' || val.amount > 0)
      .map(([method, val]) => ({
        method,
        amount: val.amount,
        count: val.count,
        sharePercent: roundPercent(val.amount, totalRevenue),
      }));

    return {
      summary: { totalRevenue, dineInRevenue, pickupRevenue, depositRevenue, totalOrders },
      timeline: Array.from(timelineMap.values()),
      byBranch,
      byPaymentMethod,
    };
  }

  private accumulatePaidInvoices(
    paidInvoices: Array<{
      finalAmount: unknown;
      paymentMethod: string | null;
      closedAt: Date | null;
      createdAt: Date;
      branch: { id: string; name: string };
      reservation: { payments: Array<{ amount: unknown; provider: string }> } | null;
    }>,
    state: Parameters<StatisticsService['applyRevenueEntry']>[0],
    addMethodAmount: (method: RevenuePaymentMethod, amount: number) => void,
  ): void {
    for (const inv of paidInvoices) {
      const amount = Number(inv.finalAmount);
      this.applyRevenueEntry(state, {
        eventDate: inv.closedAt ?? inv.createdAt,
        branchId: inv.branch.id,
        branchName: inv.branch.name,
        amount,
        channel: 'dineIn',
        countOrder: true,
      });

      let coveredByGateway = 0;
      const linkedPayments = inv.reservation?.payments ?? [];
      for (const tx of linkedPayments) {
        const txAmount = Math.min(Number(tx.amount), Math.max(0, amount - coveredByGateway));
        if (txAmount > 0) {
          addMethodAmount(normalizePaymentMethod(tx.provider), txAmount);
          coveredByGateway += txAmount;
        }
      }
      const remaining = Math.max(0, amount - coveredByGateway);
      if (remaining > 0) {
        addMethodAmount(normalizePaymentMethod(inv.paymentMethod), remaining);
      }
    }
  }

  private accumulateUninvoicedDeposits(
    uninvoicedTx: Array<{
      amount: unknown;
      provider: string;
      paidAt: Date | null;
      createdAt: Date;
      reservation: { branch: { id: string; name: string } } | null;
    }>,
    state: Parameters<StatisticsService['applyRevenueEntry']>[0],
    addMethodAmount: (method: RevenuePaymentMethod, amount: number) => void,
  ): void {
    for (const tx of uninvoicedTx) {
      if (!tx.reservation) continue;
      const amount = Number(tx.amount);
      this.applyRevenueEntry(state, {
        eventDate: tx.paidAt ?? tx.createdAt,
        branchId: tx.reservation.branch.id,
        branchName: tx.reservation.branch.name,
        amount,
        channel: 'deposit',
        countOrder: true,
      });
      addMethodAmount(normalizePaymentMethod(tx.provider), amount);
    }
  }

  private accumulatePickupOrders(
    pickupOrders: Array<{
      totalAmount: unknown;
      status: PickupOrderStatus;
      updatedAt: Date;
      branch: { id: string; name: string };
      payments: Array<{
        amount: unknown;
        provider: string;
        paidAt: Date | null;
        createdAt: Date;
      }>;
    }>,
    startUtc: Date,
    endUtc: Date,
    state: Parameters<StatisticsService['applyRevenueEntry']>[0],
    addMethodAmount: (method: RevenuePaymentMethod, amount: number) => void,
  ): void {
    for (const order of pickupOrders) {
      const successTxs = order.payments.filter((tx) => {
        const d = tx.paidAt ?? tx.createdAt;
        return d >= startUtc && d <= endUtc;
      });

      if (successTxs.length > 0) {
        let countedOrder = false;
        for (const tx of successTxs) {
          const amount = Number(tx.amount);
          this.applyRevenueEntry(state, {
            eventDate: tx.paidAt ?? tx.createdAt,
            branchId: order.branch.id,
            branchName: order.branch.name,
            amount,
            channel: 'pickup',
            countOrder: !countedOrder,
          });
          countedOrder = true;
          addMethodAmount(normalizePaymentMethod(tx.provider), amount);
        }
      } else if (
        order.status === PickupOrderStatus.COMPLETED &&
        order.payments.length === 0 &&
        order.updatedAt >= startUtc &&
        order.updatedAt <= endUtc
      ) {
        const amount = Number(order.totalAmount);
        this.applyRevenueEntry(state, {
          eventDate: order.updatedAt,
          branchId: order.branch.id,
          branchName: order.branch.name,
          amount,
          channel: 'pickup',
          countOrder: true,
        });
        addMethodAmount('CASH', amount);
      }
    }
  }

  private initTimelineMap(
    fromDate: string,
    toDate: string,
    groupBy: RevenueGroupBy,
  ): Map<string, IRevenueTimelinePoint> {
    const map = new Map<string, IRevenueTimelinePoint>();

    if (groupBy === 'month') {
      let currentMonth = fromDate.slice(0, 7);
      const endMonth = toDate.slice(0, 7);
      while (currentMonth <= endMonth) {
        map.set(currentMonth, {
          period: currentMonth,
          label: formatPeriodLabel(currentMonth, 'month'),
          totalRevenue: 0,
          dineInRevenue: 0,
          pickupRevenue: 0,
          depositRevenue: 0,
          orderCount: 0,
        });
        const [y, m] = currentMonth.split('-').map(Number);
        const nextDate = new Date(Date.UTC(y, m, 1));
        currentMonth = nextDate.toISOString().slice(0, 7);
      }
      return map;
    }

    let cursor = fromDate;
    while (cursor <= toDate) {
      map.set(cursor, {
        period: cursor,
        label: formatPeriodLabel(cursor, 'day'),
        totalRevenue: 0,
        dineInRevenue: 0,
        pickupRevenue: 0,
        depositRevenue: 0,
        orderCount: 0,
      });
      cursor = addDaysToIsoDate(cursor, 1);
    }
    return map;
  }

  private async fetchTopMenuItems(
    startUtc: Date,
    endUtc: Date,
    branchId: string | null,
  ): Promise<ITopMenuItemStat[]> {
    const branchFilter = branchId ? { branchId } : {};

    const [dineInItems, pickupItems] = await Promise.all([
      this.prisma.orderItem.findMany({
        where: {
          status: { not: KitchenItemStatus.CANCELLED },
          batch: {
            invoice: {
              status: InvoiceStatus.PAID,
              ...branchFilter,
              OR: [
                { closedAt: { gte: startUtc, lte: endUtc } },
                { closedAt: null, createdAt: { gte: startUtc, lte: endUtc } },
              ],
            },
          },
        },
        select: {
          menuItemId: true,
          quantity: true,
          subtotal: true,
          menuItem: {
            select: {
              name: true,
              imageUrl: true,
              category: { select: { name: true } },
            },
          },
        },
      }),
      this.prisma.pickupOrderItem.findMany({
        where: {
          order: {
            status: PickupOrderStatus.COMPLETED,
            ...branchFilter,
            updatedAt: { gte: startUtc, lte: endUtc },
          },
        },
        select: {
          menuItemId: true,
          quantity: true,
          subtotal: true,
          menuItem: {
            select: {
              name: true,
              imageUrl: true,
              category: { select: { name: true } },
            },
          },
        },
      }),
    ]);

    const itemMap = new Map<string, ITopMenuItemStat>();
    const accumulate = (rows: typeof dineInItems) => {
      for (const row of rows) {
        const existing = itemMap.get(row.menuItemId);
        const rev = Number(row.subtotal);
        if (existing) {
          existing.totalQuantity += row.quantity;
          existing.totalRevenue += rev;
        } else {
          itemMap.set(row.menuItemId, {
            menuItemId: row.menuItemId,
            name: row.menuItem.name,
            imageUrl: row.menuItem.imageUrl,
            categoryName: row.menuItem.category.name,
            totalQuantity: row.quantity,
            totalRevenue: rev,
          });
        }
      }
    };

    accumulate(dineInItems);
    accumulate(pickupItems);

    return Array.from(itemMap.values())
      .sort((a, b) => b.totalRevenue - a.totalRevenue || b.totalQuantity - a.totalQuantity)
      .slice(0, 8);
  }
}
