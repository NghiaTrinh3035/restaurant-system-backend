import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  RestaurantBranchStatus,
  RestaurantTableStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { QueryAvailableSlotsDto } from '../dto/query-available-slots.dto';
import {
  MAX_RESERVATION_TABLES,
  buildActiveReservationWhere,
  getReservationTableIds,
  MAX_ADVANCE_DAYS,
  MIN_LEAD_TIME_MINUTES,
  SLOT_STEP_MINUTES,
  addDaysToDateString,
  generateDailyTimeSlots,
  getLocalNow,
  getSuitableCapacityLimit,
  isTimeRangeOverlap,
  timeStringToMinutes,
  toDateOnly,
} from '../helpers/reservation.helper';

type DbClient = PrismaService | Prisma.TransactionClient;

const branchContextInclude = {
  operatingHours: true,
  tables: {
    where: { isActive: true, status: { not: RestaurantTableStatus.MAINTENANCE } },
    include: { tableType: true },
  },
} satisfies Prisma.RestaurantBranchInclude;

export type BranchContext = Prisma.RestaurantBranchGetPayload<{ include: typeof branchContextInclude }>;
export type BranchTable = BranchContext['tables'][number];

export interface ServiceWindow {
  isOpen: boolean;
  openTime: string;
  closeTime: string;
  slotDuration: number;
}

export interface ActiveReservationSlot {
  id: string;
  tableId: string | null;
  reservationTables?: Array<{ tableId: string }>;
  userId: string | null;
  customerPhone: string;
  guestCount: number;
  reservationTime: string;
  slotDurationMinutes: number;
}

/**
 * Quy tắc khả dụng của đặt bàn: giờ mở cửa, thời gian đặt trước, sức chứa và trùng khung giờ.
 */
@Injectable()
export class ReservationAvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  async getBranchContext(branchId: string): Promise<BranchContext> {
    const branch = await this.prisma.restaurantBranch.findUnique({
      where: { id: branchId },
      include: branchContextInclude,
    });

    if (!branch || branch.status !== RestaurantBranchStatus.ACTIVE) {
      throw new NotFoundException('Chi nhánh không tồn tại hoặc đã ngừng hoạt động.');
    }
    return branch;
  }

  getServiceWindow(branch: BranchContext, dateStr: string): ServiceWindow {
    const dayOfWeek = toDateOnly(dateStr).getUTCDay();
    const schedule = branch.operatingHours.find((h) => h.dayOfWeek === dayOfWeek);

    return {
      isOpen: schedule ? schedule.isOpen : true,
      openTime: schedule?.openTime || branch.openingTime || '08:00',
      closeTime: schedule?.closeTime || branch.closingTime || '22:00',
      slotDuration: branch.slotDurationMinutes || 90,
    };
  }

  /**
   * Kiểm tra ngày/giờ khách chọn có hợp lệ để đặt bàn hay không (ném lỗi nếu không hợp lệ).
   */
  validateBookingTime(
    branch: BranchContext,
    dateStr: string,
    time: string,
    durationMinutes?: number,
  ): ServiceWindow {
    const now = getLocalNow();
    if (dateStr < now.date) {
      throw new BadRequestException('Không thể đặt bàn vào ngày trong quá khứ.');
    }
    if (dateStr > addDaysToDateString(now.date, MAX_ADVANCE_DAYS)) {
      throw new BadRequestException(`Chỉ nhận đặt bàn trước tối đa ${MAX_ADVANCE_DAYS} ngày.`);
    }

    const window = this.getServiceWindow(branch, dateStr);
    if (!window.isOpen) {
      throw new BadRequestException('Chi nhánh không mở cửa phục vụ vào ngày đã chọn.');
    }

    const duration = durationMinutes && durationMinutes > 0 ? durationMinutes : window.slotDuration;
    const reqMins = timeStringToMinutes(time);
    const openMins = timeStringToMinutes(window.openTime);
    const closeMins = timeStringToMinutes(window.closeTime);
    if (reqMins < openMins || reqMins + duration > closeMins) {
      throw new BadRequestException(
        `Giờ đặt bàn (${time}) nằm ngoài khung giờ nhận khách (${window.openTime} - ${window.closeTime}, cần ${duration} phút phục vụ).`,
      );
    }
    if ((reqMins - openMins) % SLOT_STEP_MINUTES !== 0) {
      throw new BadRequestException('Giờ đặt bàn không hợp lệ, vui lòng chọn theo khung giờ gợi ý.');
    }
    if (dateStr === now.date && reqMins < now.minutes + MIN_LEAD_TIME_MINUTES) {
      throw new BadRequestException(
        `Vui lòng đặt bàn trước giờ đến ít nhất ${MIN_LEAD_TIME_MINUTES} phút.`,
      );
    }

    return { ...window, slotDuration: duration };
  }

  getActiveReservations(
    branchId: string,
    dateStr: string,
    client: DbClient = this.prisma,
  ): Promise<ActiveReservationSlot[]> {
    return client.reservation.findMany({
      where: {
        branchId,
        reservationDate: toDateOnly(dateStr),
        ...buildActiveReservationWhere(),
      },
      select: {
        id: true,
        tableId: true,
        reservationTables: { select: { tableId: true } },
        userId: true,
        customerPhone: true,
        guestCount: true,
        reservationTime: true,
        slotDurationMinutes: true,
      },
    });
  }

  filterOverlapping(
    reservations: ActiveReservationSlot[],
    startMins: number,
    duration: number,
  ): ActiveReservationSlot[] {
    return reservations.filter((r) =>
      isTimeRangeOverlap(startMins, duration, timeStringToMinutes(r.reservationTime), r.slotDurationMinutes),
    );
  }

  /**
   * Số bàn phù hợp số khách còn trống trong khung giờ:
   * - Bàn đã gán cho đơn trùng giờ bị loại.
   * - Mỗi đơn trùng giờ chưa gán bàn (nhà hàng tự xếp) chiếm 1 bàn có thể dùng cho nhóm này.
   */
  private findSmallestFittingTableIndex(pool: BranchTable[], neededGuests: number): number {
    let bestIdx = -1;
    for (let i = 0; i < pool.length; i++) {
      const capacity = pool[i].tableType.capacity;
      if (capacity >= neededGuests && (bestIdx === -1 || capacity < pool[bestIdx].tableType.capacity)) {
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private consumeTablesForGroup(
    pool: BranchTable[],
    neededGuests: number,
    allowSingleOversized: boolean,
  ): boolean {
    if (pool.length === 0) return false;

    if (allowSingleOversized) {
      const bestIdx = this.findSmallestFittingTableIndex(pool, neededGuests);
      if (bestIdx !== -1) {
        pool.splice(bestIdx, 1);
        return true;
      }
    }

    const descending = [...pool].sort((a, b) => b.tableType.capacity - a.tableType.capacity);
    const chosenIds = new Set<string>();
    let covered = 0;
    for (const t of descending) {
      if (chosenIds.size >= MAX_RESERVATION_TABLES) break;
      chosenIds.add(t.id);
      covered += t.tableType.capacity;
      if (covered >= neededGuests) break;
    }
    if (covered < neededGuests) return false;

    for (let i = pool.length - 1; i >= 0; i--) {
      if (chosenIds.has(pool[i].id)) {
        pool.splice(i, 1);
      }
    }
    return true;
  }

  countRemainingTables(
    tables: BranchTable[],
    reservations: ActiveReservationSlot[],
    guestCount: number,
    startMins: number,
    duration: number,
  ): number {
    const capacities = tables.map((t) => t.tableType.capacity);
    const limit = getSuitableCapacityLimit(guestCount, capacities);
    const overlapping = this.filterOverlapping(reservations, startMins, duration);
    const reservedTableIds = new Set<string>();
    for (const r of overlapping) {
      for (const id of getReservationTableIds(r)) {
        reservedTableIds.add(id);
      }
    }

    const pool = tables.filter((t) => !reservedTableIds.has(t.id));
    const unassigned = overlapping
      .filter((r) => getReservationTableIds(r).length === 0)
      .sort((a, b) => b.guestCount - a.guestCount);

    for (const u of unassigned) {
      if (!this.consumeTablesForGroup(pool, u.guestCount, true)) {
        return 0;
      }
    }

    const freeSuitable = pool.filter((t) => {
      const capacity = t.tableType.capacity;
      return capacity >= guestCount && capacity <= limit;
    });

    if (freeSuitable.length > 0) {
      return freeSuitable.length;
    }

    const hasSingleCapableTable = capacities.some((c) => c >= guestCount);
    const combinePool = hasSingleCapableTable
      ? pool.filter((t) => t.tableType.capacity < guestCount)
      : [...pool];

    let combinableGroups = 0;
    while (this.consumeTablesForGroup(combinePool, guestCount, !hasSingleCapableTable)) {
      combinableGroups++;
    }

    return combinableGroups;
  }

  async getAvailableSlots(query: QueryAvailableSlotsDto) {
    const branch = await this.getBranchContext(query.branchId);
    const guestCount = query.guestCount || 2;
    const window = this.getServiceWindow(branch, query.date);
    const now = getLocalNow();
    const duration = query.durationMinutes && query.durationMinutes > 0 ? query.durationMinutes : window.slotDuration;

    const baseResponse = {
      branchId: branch.id,
      branchName: branch.name,
      date: query.date,
      slotDurationMinutes: window.slotDuration,
      durationMinutes: duration,
      openTime: window.openTime,
      closeTime: window.closeTime,
    };

    if (!window.isOpen) {
      return { ...baseResponse, slots: [], message: 'Chi nhánh không mở cửa vào ngày này.' };
    }
    if (query.date < now.date || query.date > addDaysToDateString(now.date, MAX_ADVANCE_DAYS)) {
      return {
        ...baseResponse,
        slots: [],
        message: `Chỉ nhận đặt bàn từ hôm nay đến ${MAX_ADVANCE_DAYS} ngày tới.`,
      };
    }
    const maxCombinableCapacity = branch.tables
      .map((t) => t.tableType.capacity)
      .sort((a, b) => b - a)
      .slice(0, MAX_RESERVATION_TABLES)
      .reduce((sum, cap) => sum + cap, 0);

    if (maxCombinableCapacity < guestCount) {
      return {
        ...baseResponse,
        slots: [],
        message: `Chi nhánh không có đủ bàn phù hợp cho ${guestCount} khách (tối đa ${MAX_RESERVATION_TABLES} bàn ghép). Vui lòng liên hệ hotline ${branch.phone} để đặt tiệc.`,
      };
    }

    const minStartMins = query.date === now.date ? now.minutes + MIN_LEAD_TIME_MINUTES : -1;
    const timeSlots = generateDailyTimeSlots(
      window.openTime,
      window.closeTime,
      duration,
      SLOT_STEP_MINUTES,
    ).filter((time) => timeStringToMinutes(time) >= minStartMins);

    const reservations = await this.getActiveReservations(branch.id, query.date);
    const nonOccupiedTables = branch.tables.filter(
      (t) => t.status !== RestaurantTableStatus.OCCUPIED,
    );

    const slots = timeSlots.map((time) => {
      const startMins = timeStringToMinutes(time);
      const isNearNow = query.date === now.date && startMins < now.minutes + duration;
      const candidateTables = isNearNow ? nonOccupiedTables : branch.tables;
      const remaining = this.countRemainingTables(
        candidateTables,
        reservations,
        guestCount,
        startMins,
        duration,
      );
      return { time, isAvailable: remaining > 0, remainingTables: remaining };
    });

    return {
      ...baseResponse,
      slots,
      message: slots.length === 0 ? 'Đã hết khung giờ nhận đặt bàn trong ngày này.' : undefined,
    };
  }
}
