import type Redis from 'ioredis';
import { ReservationStatus, RestaurantTableStatus } from '@prisma/client';
import {
  getLocalNow,
  getReservationTableIds,
  minutesToTimeString,
  timeStringToMinutes,
  toDateOnly,
  toDateString,
} from 'src/modules/reservations/helpers/reservation.helper';

const DEFAULT_SLOT_DURATION_MINUTES = 90;
const MINUTES_PER_DAY = 24 * 60;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface ActiveLockMeta {
  tableId: string;
  ttl: number;
}

export interface ReservationSlotMeta {
  id?: string;
  reservationCode?: string;
  tableId?: string | null;
  reservationTables?: Array<{ tableId: string }>;
  reservationDate?: Date | string;
  reservationTime: string;
  slotDurationMinutes?: number | null;
  customerName: string;
  guestCount: number;
  status?: string;
}

export interface TableReservationSummary {
  id?: string;
  reservationCode?: string;
  reservationDate?: string;
  reservationTime: string;
  estimatedEndTime: string;
  slotDurationMinutes: number;
  customerName: string;
  guestCount: number;
  status?: string;
}

export interface SeatedExpirationInput {
  reservationDate: Date;
  reservationTime: string;
  slotDurationMinutes?: number | null;
  updatedAt?: Date | null;
}

export type NextReservationSummary = TableReservationSummary;

export function resolveSlotDurationMinutes(slotDurationMinutes?: number | null): number {
  return typeof slotDurationMinutes === 'number' && slotDurationMinutes > 0
    ? slotDurationMinutes
    : DEFAULT_SLOT_DURATION_MINUTES;
}

export function computeEstimatedEndTime(
  reservationTime: string,
  slotDurationMinutes?: number | null,
): string {
  const duration = resolveSlotDurationMinutes(slotDurationMinutes);
  const startMins = timeStringToMinutes(reservationTime);
  const endMins = (startMins + duration) % MINUTES_PER_DAY;
  return minutesToTimeString(endMins);
}

/**
 * Kiểm tra đơn đặt bàn đang SEATED đã hết thời lượng dùng bữa hay chưa.
 * Bao phủ cả đơn trong ngày, đơn kéo qua nửa đêm lẫn đơn quá hạn từ những ngày trước đó.
 */
export function isSeatedReservationExpired(
  res: SeatedExpirationInput,
  now: { date: string; minutes: number } = getLocalNow(),
): boolean {
  const duration = resolveSlotDurationMinutes(res.slotDurationMinutes);
  const resDateStr = toDateString(res.reservationDate);
  const todayMs = toDateOnly(now.date).getTime();
  const resDateMs = toDateOnly(resDateStr).getTime();
  const daysDiff = Math.round((todayMs - resDateMs) / MS_PER_DAY);

  if (daysDiff < 0) return false;

  let startMins = timeStringToMinutes(res.reservationTime);
  if (res.updatedAt) {
    const updatedLocal = getLocalNow(res.updatedAt);
    if (updatedLocal.date === resDateStr) {
      startMins = Math.max(startMins, updatedLocal.minutes);
    }
  }

  const elapsedNowMins = daysDiff * MINUTES_PER_DAY + now.minutes;
  const expiredAtMins = startMins + duration;
  return elapsedNowMins >= expiredAtMins;
}

function toReservationSummary(
  res: ReservationSlotMeta,
  includeStatus: boolean,
): TableReservationSummary {
  const slotDurationMinutes = resolveSlotDurationMinutes(res.slotDurationMinutes);
  const reservationDateStr = res.reservationDate
    ? res.reservationDate instanceof Date
      ? toDateString(res.reservationDate)
      : String(res.reservationDate).slice(0, 10)
    : undefined;
  return {
    ...(res.id ? { id: res.id } : {}),
    ...(res.reservationCode ? { reservationCode: res.reservationCode } : {}),
    ...(reservationDateStr ? { reservationDate: reservationDateStr } : {}),
    reservationTime: res.reservationTime,
    estimatedEndTime: computeEstimatedEndTime(res.reservationTime, slotDurationMinutes),
    slotDurationMinutes,
    customerName: res.customerName,
    guestCount: res.guestCount,
    ...(includeStatus && res.status ? { status: res.status } : {}),
  };
}

export function buildCurrentReservationMap(
  reservations: ReservationSlotMeta[],
  includeStatus = true,
): Map<string, TableReservationSummary> {
  const currentReservationMap = new Map<string, TableReservationSummary>();
  for (const res of reservations) {
    if (res.status !== ReservationStatus.SEATED) continue;
    for (const tableId of getReservationTableIds(res)) {
      if (!currentReservationMap.has(tableId)) {
        currentReservationMap.set(tableId, toReservationSummary(res, includeStatus));
      }
    }
  }
  return currentReservationMap;
}

export function buildNextReservationMap(
  reservations: ReservationSlotMeta[],
  minMinutes: number,
  includeStatus: boolean,
): Map<string, TableReservationSummary> {
  const nextReservationMap = new Map<string, TableReservationSummary>();
  for (const res of reservations) {
    if (res.status === ReservationStatus.SEATED) continue;
    const duration = resolveSlotDurationMinutes(res.slotDurationMinutes);
    const resMins = timeStringToMinutes(res.reservationTime);
    // Giữ các đơn đặt bàn trong ngày còn trong khung giờ dự kiến hoặc sắp diễn ra
    if (resMins + duration <= minMinutes) continue;
    for (const tableId of getReservationTableIds(res)) {
      if (!nextReservationMap.has(tableId)) {
        nextReservationMap.set(tableId, toReservationSummary(res, includeStatus));
      }
    }
  }
  return nextReservationMap;
}

export function buildTableTurnoverSummary<
  T extends { id: string; floor: number; status: RestaurantTableStatus },
>(
  tables: T[],
  locks: ActiveLockMeta[],
  dirtyTimes: Record<string, string>,
  nextReservationMap: Map<string, TableReservationSummary>,
  currentReservationMap: Map<string, TableReservationSummary> = new Map(),
) {
  let available = 0;
  let locked = 0;
  let occupied = 0;
  let dirty = 0;
  let maintenance = 0;

  type TurnoverTable = T & {
    dirtySince: number | null;
    lockStatus: {
      isLocked: boolean;
      lockedByMe: boolean;
      expiresIn: number | null;
    };
    currentReservation: TableReservationSummary | null;
    nextReservation: TableReservationSummary | null;
    isReserved: boolean;
  };
  const floorMap = new Map<number, TurnoverTable[]>();

  for (const t of tables) {
    const activeLock = locks.find((l) => l.tableId === t.id);
    if (activeLock) locked++;

    if (t.status === RestaurantTableStatus.AVAILABLE) available++;
    else if (t.status === RestaurantTableStatus.OCCUPIED) occupied++;
    else if (t.status === RestaurantTableStatus.DIRTY) dirty++;
    else if (t.status === RestaurantTableStatus.MAINTENANCE) maintenance++;

    const dirtyTimestampStr = dirtyTimes[t.id];
    const dirtySince =
      t.status === RestaurantTableStatus.DIRTY
        ? dirtyTimestampStr
          ? Number(dirtyTimestampStr)
          : Date.now()
        : null;

    const currentRes = currentReservationMap.get(t.id) || null;
    const nextRes = nextReservationMap.get(t.id) || null;
    const list = floorMap.get(t.floor) || [];
    list.push({
      ...t,
      dirtySince,
      lockStatus: {
        isLocked: !!activeLock,
        lockedByMe: false,
        expiresIn: activeLock?.ttl || null,
      },
      currentReservation: currentRes,
      nextReservation: nextRes,
      isReserved: !!nextRes,
    });
    floorMap.set(t.floor, list);
  }

  const totalActive = tables.length;
  const occupancyRate = totalActive > 0 ? Math.round((occupied / totalActive) * 100) : 0;
  const floors = Array.from(floorMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([floor, floorTables]) => ({ floor, tables: floorTables }));

  return {
    summary: { total: totalActive, available, locked, occupied, dirty, maintenance, occupancyRate },
    floors,
  };
}

export function mapTablesWithRealtimeMeta<
  T extends { id: string; branchId: string; status: RestaurantTableStatus },
>(
  tables: T[],
  locks: ActiveLockMeta[],
  dirtyTimesMap: Map<string, string>,
  nextReservationMap: Map<string, TableReservationSummary>,
  currentReservationMap: Map<string, TableReservationSummary> = new Map(),
) {
  return tables.map((t) => {
    const activeLock = locks.find((l) => l.tableId === t.id);
    const currentRes = currentReservationMap.get(t.id) || null;
    const nextRes = nextReservationMap.get(t.id) || null;
    const dirtyTimestampStr = dirtyTimesMap.get(t.id);
    const dirtySince =
      t.status === RestaurantTableStatus.DIRTY
        ? dirtyTimestampStr
          ? Number(dirtyTimestampStr)
          : Date.now()
        : null;

    return {
      ...t,
      dirtySince,
      lockStatus: {
        isLocked: !!activeLock,
        lockedByMe: false,
        expiresIn: activeLock?.ttl || null,
      },
      currentReservation: currentRes,
      nextReservation: nextRes,
      isReserved: !!nextRes,
    };
  });
}

export async function syncTablesStatusInRedis(
  redisClient: Redis,
  branchId: string,
  tableIds: string[],
  status: RestaurantTableStatus,
): Promise<number | null> {
  if (tableIds.length === 0) return null;

  const nowTs = Date.now().toString();
  const dirtySince = status === RestaurantTableStatus.DIRTY ? Number(nowTs) : null;
  const pipeline = redisClient.pipeline();

  if (status === RestaurantTableStatus.DIRTY) {
    for (const id of tableIds) {
      pipeline.hset(`table:dirty-times:${branchId}`, id, nowTs);
    }
    pipeline.srem(`table:dirty-alerted:${branchId}`, ...tableIds);
  } else {
    pipeline.hdel(`table:dirty-times:${branchId}`, ...tableIds);
    pipeline.srem(`table:dirty-alerted:${branchId}`, ...tableIds);
  }

  if (status === RestaurantTableStatus.OCCUPIED) {
    for (const id of tableIds) {
      pipeline.hset(`table:occupied-times:${branchId}`, id, nowTs);
    }
  } else {
    pipeline.hdel(`table:occupied-times:${branchId}`, ...tableIds);
  }

  await pipeline.exec();
  return dirtySince;
}
