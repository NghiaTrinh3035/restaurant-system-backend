import type Redis from 'ioredis';
import { RestaurantTableStatus } from '@prisma/client';
import {
  getReservationTableIds,
  timeStringToMinutes,
} from 'src/modules/reservations/helpers/reservation.helper';

export interface ActiveLockMeta {
  tableId: string;
  ttl: number;
}

export interface ReservationSlotMeta {
  tableId?: string | null;
  reservationTables?: Array<{ tableId: string }>;
  reservationTime: string;
  customerName: string;
  guestCount: number;
  status?: string;
}

export interface NextReservationSummary {
  reservationTime: string;
  customerName: string;
  guestCount: number;
  status?: string;
}

export function buildNextReservationMap(
  reservations: ReservationSlotMeta[],
  minMinutes: number,
  includeStatus: boolean,
): Map<string, NextReservationSummary> {
  const nextReservationMap = new Map<string, NextReservationSummary>();
  for (const res of reservations) {
    const resMins = timeStringToMinutes(res.reservationTime);
    if (resMins < minMinutes) continue;
    for (const tableId of getReservationTableIds(res)) {
      if (!nextReservationMap.has(tableId)) {
        nextReservationMap.set(tableId, {
          reservationTime: res.reservationTime,
          customerName: res.customerName,
          guestCount: res.guestCount,
          ...(includeStatus && res.status ? { status: res.status } : {}),
        });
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
  nextReservationMap: Map<string, NextReservationSummary>,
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
    nextReservation: NextReservationSummary | null;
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
  nextReservationMap: Map<string, NextReservationSummary>,
) {
  return tables.map((t) => {
    const activeLock = locks.find((l) => l.tableId === t.id);
    const nextRes = nextReservationMap.get(t.id);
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
      nextReservation: nextRes || null,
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
