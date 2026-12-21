import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.module';
import Redis from 'ioredis';
import { SearchAvailableTablesDto } from '../dto/search-available-tables.dto';
import { RestaurantBranchStatus, RestaurantTableStatus, Role } from '@prisma/client';
import {
  ACTIVE_RESERVATION_STATUSES,
  MAX_RESERVATION_TABLES,
  getLocalNow,
  getReservationTableIds,
  isTimeRangeOverlap,
  timeStringToMinutes,
  toDateOnly,
} from 'src/modules/reservations/helpers/reservation.helper';

export interface ITableLockInfo {
  tableId: string;
  branchId: string;
  date: string;
  time: string;
  lockedBy: string;
  userEmail: string;
  lockedAt: string;
  expiresAt: string;
  tableNumber?: string;
}

export interface ITableSlot {
  branchId: string;
  tableId: string;
  date: string;
  time: string;
}

export interface IStoredLock extends ITableLockInfo {
  ttl: number;
}

interface ReservationCandidate {
  tableId: string | null;
  reservationTables: Array<{ tableId: string }>;
  reservationTime: string;
  slotDurationMinutes: number;
}

const LOCK_PREFIX = 'table:lock';
const OWNER_PREFIX = 'table:lock-owners';
const BRANCH_DATE_INDEX_PREFIX = 'table:lock-index';
const INDEX_MIN_TTL_SECONDS = 86_400;

// Kiểm tra trùng khung giờ (overlap), giới hạn MAX_RESERVATION_TABLES, nhả khóa khung giờ cũ và cập nhật index nguyên tử trong Redis.
const LOCK_TABLE_LUA = `
local targetKey = KEYS[1]
local ownerSet = KEYS[2]
local indexSet = KEYS[3]
local userId = ARGV[1]
local payloadJson = ARGV[2]
local ttlSeconds = tonumber(ARGV[3])
local maxTables = tonumber(ARGV[4])
local slotPrefix = ARGV[5]
local slotSuffix = ARGV[6]
local tableDatePrefix = ARGV[7]
local startMins = tonumber(ARGV[8])
local durationMins = tonumber(ARGV[9])
local indexTtlSeconds = tonumber(ARGV[10])

local function parseOwner(raw)
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' then
    return decoded.lockedBy
  end
  return nil
end

local function isSameSlotKey(key)
  local prefixLen = #slotPrefix
  local suffixLen = #slotSuffix
  if #key <= prefixLen + suffixLen then
    return false
  end
  return string.sub(key, 1, prefixLen) == slotPrefix and string.sub(key, -suffixLen) == slotSuffix
end

local function extractBranchAndDate(key)
  return string.match(key, '^table:lock:([^:]+):[^:]+:([^:]+):.+$')
end

local function parseTimeMins(timeStr)
  local hh, mm = string.match(timeStr or '', '^(%d+):(%d+)$')
  if not hh or not mm then
    return nil
  end
  return tonumber(hh) * 60 + tonumber(mm)
end

-- 1. Kiểm tra lock trùng slot hoặc trùng khoảng thời gian trên cùng bàn
local existingTarget = redis.call('GET', targetKey)
if existingTarget then
  local existingOwner = parseOwner(existingTarget)
  if existingOwner ~= userId then
    return cjson.encode({ status = 'LOCKED_BY_OTHER', released = {} })
  end
end

local indexMembers = redis.call('SMEMBERS', indexSet)
local tablePrefixLen = #tableDatePrefix
for _, idxKey in ipairs(indexMembers) do
  if idxKey ~= targetKey and string.sub(idxKey, 1, tablePrefixLen) == tableDatePrefix then
    local otherTime = string.sub(idxKey, tablePrefixLen + 1)
    local otherStart = parseTimeMins(otherTime)
    if otherStart and startMins < (otherStart + durationMins) and otherStart < (startMins + durationMins) then
      local otherRaw = redis.call('GET', idxKey)
      if not otherRaw then
        redis.call('SREM', indexSet, idxKey)
      else
        local otherOwner = parseOwner(otherRaw)
        if otherOwner ~= userId then
          return cjson.encode({ status = 'LOCKED_BY_OTHER', released = {} })
        end
      end
    end
  end
end

-- 2. Kiểm tra danh sách bàn đang giữ của user, nhả bàn thuộc slot khác
local members = redis.call('SMEMBERS', ownerSet)
local sameSlotKeys = {}
local released = {}
local hasTargetInSameSlot = false

for _, memberKey in ipairs(members) do
  local raw = redis.call('GET', memberKey)
  if not raw then
    redis.call('SREM', ownerSet, memberKey)
    local oldBranch, oldDate = extractBranchAndDate(memberKey)
    if oldBranch and oldDate then
      redis.call('SREM', '${BRANCH_DATE_INDEX_PREFIX}:' .. oldBranch .. ':' .. oldDate, memberKey)
    end
  else
    local ownerId = parseOwner(raw)
    if ownerId ~= userId then
      redis.call('SREM', ownerSet, memberKey)
    elseif isSameSlotKey(memberKey) then
      table.insert(sameSlotKeys, memberKey)
      if memberKey == targetKey then
        hasTargetInSameSlot = true
      end
    else
      redis.call('DEL', memberKey)
      redis.call('SREM', ownerSet, memberKey)
      local oldBranch, oldDate = extractBranchAndDate(memberKey)
      if oldBranch and oldDate then
        redis.call('SREM', '${BRANCH_DATE_INDEX_PREFIX}:' .. oldBranch .. ':' .. oldDate, memberKey)
      end
      table.insert(released, raw)
    end
  end
end

if not hasTargetInSameSlot and #sameSlotKeys >= maxTables then
  return cjson.encode({ status = 'MAX_TABLES_REACHED', released = released })
end

-- 3. Ghi khóa mới và cập nhật cả ownerSet lẫn branch-date index
redis.call('SET', targetKey, payloadJson, 'EX', ttlSeconds)
redis.call('SADD', ownerSet, targetKey)
redis.call('EXPIRE', ownerSet, ttlSeconds)
redis.call('SADD', indexSet, targetKey)
redis.call('EXPIRE', indexSet, indexTtlSeconds)

for _, sameKey in ipairs(sameSlotKeys) do
  if sameKey ~= targetKey then
    redis.call('EXPIRE', sameKey, ttlSeconds)
  end
end

return cjson.encode({ status = 'OK', released = released })
`;

@Injectable()
export class TableLockService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redisClient: Redis,
  ) {}

  /**
   * Tìm bàn cho một khung giờ cụ thể (ngày + giờ đến) theo số khách.
   * Bàn bị coi là đã đặt nếu có đơn trùng khung giờ, hoặc đang có khách ngồi khi khung giờ đặt sát hiện tại.
   */
  async searchAvailableTables(dto: SearchAvailableTablesDto, currentUserId?: string) {
    const [branch, tables, candidateReservations, locks] = await Promise.all([
      this.prisma.restaurantBranch.findUnique({
        where: { id: dto.branchId },
        select: { id: true, status: true, slotDurationMinutes: true },
      }),
      this.prisma.restaurantTable.findMany({
        where: {
          branchId: dto.branchId,
          isActive: true,
          status: { not: RestaurantTableStatus.MAINTENANCE },
        },
        include: {
          tableType: true,
          branch: { select: { id: true, name: true } },
        },
        orderBy: [{ floor: 'asc' }, { tableType: { capacity: 'asc' } }, { tableNumber: 'asc' }],
      }),
      this.fetchReservationCandidates(dto.branchId, dto.date),
      this.getLocksOnDate(dto.branchId, dto.date),
    ]);

    if (!branch || branch.status !== RestaurantBranchStatus.ACTIVE) {
      throw new NotFoundException('Chi nhánh không tồn tại hoặc đã ngừng hoạt động.');
    }

    const duration =
      dto.durationMinutes && dto.durationMinutes > 0
        ? dto.durationMinutes
        : branch.slotDurationMinutes || 90;
    const startMins = timeStringToMinutes(dto.time);
    const reservedIds = this.filterOverlappingReservationTableIds(
      candidateReservations,
      startMins,
      duration,
    );
    const occupiedBlocks = this.isNearNow(dto.date, startMins, duration);
    const candidateTables = tables.filter((t) => !dto.floor || t.floor === dto.floor);

    const results: Array<
      (typeof tables)[number] & {
        isReserved: boolean;
        isOccupiedNow: boolean;
        lockStatus: { isLocked: boolean; lockedByMe: boolean; expiresIn: number | null };
      }
    > = [];
    for (const table of candidateTables) {
      const overlappingLocks = locks.filter(
        (l) =>
          l.tableId === table.id &&
          isTimeRangeOverlap(startMins, duration, timeStringToMinutes(l.time), duration),
      );
      const myLock = currentUserId ? overlappingLocks.find((l) => l.lockedBy === currentUserId) : undefined;
      const otherLock = overlappingLocks.find((l) => l.lockedBy !== currentUserId);
      const activeLock = myLock || otherLock;

      if (!dto.includeLocked && otherLock) continue;

      const isOccupiedNow = occupiedBlocks && table.status === RestaurantTableStatus.OCCUPIED;
      results.push({
        ...table,
        isReserved: reservedIds.has(table.id) || isOccupiedNow,
        isOccupiedNow,
        lockStatus: {
          isLocked: !!activeLock,
          lockedByMe: !!myLock,
          expiresIn: activeLock && activeLock.ttl > 0 ? activeLock.ttl : null,
        },
      });
    }

    return results;
  }

  /**
   * Giữ bàn tạm thời cho một khung giờ (mặc định 10 phút). Cho phép giữ tối đa MAX_RESERVATION_TABLES bàn
   * trong cùng khung giờ (chi nhánh + ngày + giờ); đổi khung giờ hoặc chi nhánh sẽ nhả các bàn cũ.
   */
  async lockTable(
    slot: ITableSlot & { guestCount?: number },
    user: { id: string; email: string },
    ttlSeconds = 600,
  ): Promise<{ success: boolean; reason?: string; lockInfo?: ITableLockInfo; releasedLocks?: ITableLockInfo[] }> {
    const startMins = timeStringToMinutes(slot.time);
    const now = getLocalNow();
    if (slot.date < now.date || (slot.date === now.date && startMins <= now.minutes)) {
      return { success: false, reason: 'Khung giờ đã qua, vui lòng chọn lại thời gian.' };
    }

    const [table, candidateReservations] = await Promise.all([
      this.prisma.restaurantTable.findFirst({
        where: { id: slot.tableId, branchId: slot.branchId, isActive: true },
        include: { tableType: true, branch: { select: { slotDurationMinutes: true, status: true } } },
      }),
      this.fetchReservationCandidates(slot.branchId, slot.date, slot.tableId),
    ]);

    if (!table || table.branch.status !== RestaurantBranchStatus.ACTIVE) {
      return { success: false, reason: 'Bàn không tồn tại tại chi nhánh này.' };
    }
    if (table.status === RestaurantTableStatus.MAINTENANCE) {
      return { success: false, reason: 'Bàn đang bảo trì, vui lòng chọn bàn khác.' };
    }
    if (table.status === RestaurantTableStatus.DIRTY) {
      return { success: false, reason: 'Bàn đang được nhân viên dọn dẹp, vui lòng chọn bàn khác hoặc chờ trong giây lát.' };
    }

    const duration = table.branch.slotDurationMinutes || 90;
    const reservedIds = this.filterOverlappingReservationTableIds(
      candidateReservations,
      startMins,
      duration,
    );
    if (reservedIds.has(slot.tableId)) {
      return { success: false, reason: 'Bàn đã có khách đặt trong khung giờ này.' };
    }
    if (this.isNearNow(slot.date, startMins, duration) && table.status === RestaurantTableStatus.OCCUPIED) {
      return { success: false, reason: 'Bàn đang có khách sử dụng, vui lòng chọn bàn khác.' };
    }

    const key = this.lockKey(slot);
    const ownerSet = this.ownerKey(user.id);
    const indexSet = this.branchDateIndexKey(slot.branchId, slot.date);
    const slotPrefix = `${LOCK_PREFIX}:${slot.branchId}:`;
    const slotSuffix = `:${slot.date}:${slot.time}`;
    const tableDatePrefix = `${LOCK_PREFIX}:${slot.branchId}:${slot.tableId}:${slot.date}:`;
    const indexTtlSeconds = Math.max(ttlSeconds, INDEX_MIN_TTL_SECONDS);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const lockPayload: ITableLockInfo = {
      tableId: slot.tableId,
      branchId: slot.branchId,
      date: slot.date,
      time: slot.time,
      lockedBy: user.id,
      userEmail: user.email,
      lockedAt: nowIso,
      expiresAt,
      tableNumber: table.tableNumber,
    };

    const rawLuaResult = await this.redisClient.eval(
      LOCK_TABLE_LUA,
      3,
      key,
      ownerSet,
      indexSet,
      user.id,
      JSON.stringify(lockPayload),
      String(ttlSeconds),
      String(MAX_RESERVATION_TABLES),
      slotPrefix,
      slotSuffix,
      tableDatePrefix,
      String(startMins),
      String(duration),
      String(indexTtlSeconds),
    );

    let luaOutcome: { status: string; released?: string[] };
    try {
      luaOutcome = JSON.parse(String(rawLuaResult)) as { status: string; released?: string[] };
    } catch {
      return { success: false, reason: 'Không thể giữ bàn vào lúc này, vui lòng thử lại.' };
    }

    const releasedLocks: ITableLockInfo[] = [];
    const rawReleasedList = Array.isArray(luaOutcome.released) ? luaOutcome.released : [];
    for (const rawLock of rawReleasedList) {
      const parsed = this.parseLock(rawLock);
      if (parsed) {
        releasedLocks.push(parsed);
      }
    }

    if (luaOutcome.status === 'LOCKED_BY_OTHER') {
      return {
        success: false,
        reason: 'Bàn này đang được giữ bởi khách hàng khác.',
        releasedLocks,
      };
    }

    if (luaOutcome.status === 'MAX_TABLES_REACHED') {
      return {
        success: false,
        reason: `Bạn chỉ có thể giữ tối đa ${MAX_RESERVATION_TABLES} bàn cùng lúc cho một đơn đặt bàn.`,
        releasedLocks,
      };
    }

    return { success: true, lockInfo: lockPayload, releasedLocks };
  }

  /**
   * Mở khóa bàn (chủ khóa hoặc Staff/Admin)
   */
  async releaseTable(
    slot: ITableSlot,
    user: { id: string; role: Role },
  ): Promise<{ success: boolean; reason?: string }> {
    const key = this.lockKey(slot);
    const existing = this.parseLock(await this.redisClient.get(key));
    if (!existing) {
      await this.redisClient.srem(this.branchDateIndexKey(slot.branchId, slot.date), key);
      return { success: true };
    }

    const isOwner = existing.lockedBy === user.id;
    const isStaffOrAdmin = user.role === Role.ADMIN || user.role === Role.STAFF;
    if (!isOwner && !isStaffOrAdmin) {
      return { success: false, reason: 'Bạn không có quyền mở khóa bàn của người khác.' };
    }

    await this.deleteLocks([
      { key, ownerId: existing.lockedBy, branchId: slot.branchId, date: slot.date },
    ]);
    return { success: true };
  }

  /** ID người đang giữ bàn cho đúng khung giờ (null nếu không ai giữ / đã hết hạn) */
  async getLockOwner(slot: ITableSlot): Promise<string | null> {
    const existing = this.parseLock(await this.redisClient.get(this.lockKey(slot)));
    return existing?.lockedBy ?? null;
  }

  /** Xóa khóa sau khi đơn đặt bàn đã được xác nhận */
  async consumeLock(slot: ITableSlot, userId: string): Promise<void> {
    const key = this.lockKey(slot);
    const existing = this.parseLock(await this.redisClient.get(key));
    if (existing?.lockedBy === userId) {
      await this.deleteLocks([
        { key, ownerId: userId, branchId: slot.branchId, date: slot.date },
      ]);
    }
  }

  /** Xóa toàn bộ khóa của một đơn đặt nhiều bàn sau khi đã xác nhận */
  async consumeSlotLocks(
    branchId: string,
    tableIds: string[],
    date: string,
    time: string,
    userId: string | null,
  ): Promise<void> {
    if (tableIds.length === 0) return;
    const keys = tableIds.map((tableId) => this.lockKey({ branchId, tableId, date, time }));
    const rawValues = await this.redisClient.mget(keys);
    const toDelete: Array<{ key: string; ownerId: string; branchId: string; date: string }> = [];

    rawValues.forEach((raw, idx) => {
      const existing = this.parseLock(raw);
      if (!existing) return;
      if (!userId || existing.lockedBy === userId) {
        toDelete.push({
          key: keys[idx],
          ownerId: existing.lockedBy,
          branchId,
          date,
        });
      }
    });

    await this.deleteLocks(toDelete);
  }

  /** Gia hạn khóa (ví dụ 15 phút khi khách đang ở cổng thanh toán) */
  async extendSlotLocks(
    branchId: string,
    tableIds: string[],
    date: string,
    time: string,
    userId: string,
    ttlSeconds: number,
  ): Promise<void> {
    if (tableIds.length === 0) return;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const ownerSet = this.ownerKey(userId);
    const indexSet = this.branchDateIndexKey(branchId, date);
    const keys = tableIds.map((tableId) => this.lockKey({ branchId, tableId, date, time }));
    const rawValues = await this.redisClient.mget(keys);

    const pipeline = this.redisClient.pipeline();
    let updatedCount = 0;

    rawValues.forEach((raw, idx) => {
      const existing = this.parseLock(raw);
      if (existing && existing.lockedBy === userId) {
        const updated: ITableLockInfo = { ...existing, expiresAt };
        pipeline.set(keys[idx], JSON.stringify(updated), 'EX', ttlSeconds);
        pipeline.sadd(ownerSet, keys[idx]);
        pipeline.sadd(indexSet, keys[idx]);
        updatedCount += 1;
      }
    });

    if (updatedCount > 0) {
      pipeline.expire(ownerSet, ttlSeconds);
      pipeline.expire(indexSet, Math.max(ttlSeconds, INDEX_MIN_TTL_SECONDS));
      await pipeline.exec();
    }
  }

  /** Giải phóng khóa theo danh sách bàn (khi thanh toán hủy/lỗi/hết hạn) */
  async releaseSlotLocksByIds(
    branchId: string,
    tableIds: string[],
    date: string,
    time: string,
  ): Promise<ITableLockInfo[]> {
    if (tableIds.length === 0) return [];
    const keys = tableIds.map((tableId) => this.lockKey({ branchId, tableId, date, time }));
    const rawValues = await this.redisClient.mget(keys);
    const released: ITableLockInfo[] = [];
    const toDelete: Array<{ key: string; ownerId: string; branchId: string; date: string }> = [];

    rawValues.forEach((raw, idx) => {
      const existing = this.parseLock(raw);
      if (!existing) return;
      released.push(existing);
      toDelete.push({
        key: keys[idx],
        ownerId: existing.lockedBy,
        branchId,
        date,
      });
    });

    await this.deleteLocks(toDelete);
    return released;
  }

  private lockKey(slot: ITableSlot): string {
    return `${LOCK_PREFIX}:${slot.branchId}:${slot.tableId}:${slot.date}:${slot.time}`;
  }

  private ownerKey(userId: string): string {
    return `${OWNER_PREFIX}:${userId}`;
  }

  private branchDateIndexKey(branchId: string, date: string): string {
    return `${BRANCH_DATE_INDEX_PREFIX}:${branchId}:${date}`;
  }

  private parseLock(raw: string | null): ITableLockInfo | null {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ITableLockInfo;
    } catch {
      return null;
    }
  }

  private async deleteLocks(
    targets: Array<{ key: string; ownerId: string; branchId: string; date: string }>,
  ): Promise<void> {
    if (targets.length === 0) return;
    const pipeline = this.redisClient.pipeline();
    for (const target of targets) {
      pipeline.del(target.key);
      pipeline.srem(this.ownerKey(target.ownerId), target.key);
      pipeline.srem(this.branchDateIndexKey(target.branchId, target.date), target.key);
    }
    await pipeline.exec();
  }

  /**
   * Lấy danh sách các khóa giữ bàn còn hiệu lực trong Redis theo chi nhánh / ngày / bàn.
   * Ưu tiên đọc qua Redis index Set theo `branchId:date` thay vì `SCAN` toàn bộ keyspace.
   */
  async getActiveLocks(branchId?: string, date?: string, tableId = '*'): Promise<IStoredLock[]> {
    const canUseIndex = Boolean(branchId && branchId !== 'ALL' && date);
    let keys: string[] = [];
    let indexKey: string | null = null;

    if (canUseIndex && branchId && date) {
      indexKey = this.branchDateIndexKey(branchId, date);
      const members = await this.redisClient.smembers(indexKey);
      if (tableId !== '*') {
        const prefix = `${LOCK_PREFIX}:${branchId}:${tableId}:${date}:`;
        keys = members.filter((k) => k.startsWith(prefix));
      } else {
        keys = members;
      }
    } else {
      const branchPattern = branchId && branchId !== 'ALL' ? branchId : '*';
      const datePattern = date || '*';
      const pattern = `${LOCK_PREFIX}:${branchPattern}:${tableId}:${datePattern}:*`;
      let cursor = '0';
      do {
        const [next, batch] = await this.redisClient.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
        cursor = next;
        keys.push(...batch);
      } while (cursor !== '0');
    }

    if (keys.length === 0) return [];

    const ttlPipeline = this.redisClient.pipeline();
    keys.forEach((k) => ttlPipeline.ttl(k));
    const [values, ttlResults] = await Promise.all([
      this.redisClient.mget(keys),
      ttlPipeline.exec(),
    ]);

    const locks: IStoredLock[] = [];
    const staleKeys: string[] = [];
    values.forEach((raw, i) => {
      const parsed = this.parseLock(raw);
      const ttlEntry = ttlResults?.[i];
      const ttl =
        ttlEntry && !ttlEntry[0] && typeof ttlEntry[1] === 'number'
          ? ttlEntry[1]
          : -1;
      if (parsed && ttl > 0) {
        locks.push({ ...parsed, ttl });
      } else {
        staleKeys.push(keys[i]);
      }
    });

    if (indexKey && staleKeys.length > 0) {
      await this.redisClient.srem(indexKey, ...staleKeys);
    }

    return locks;
  }

  private async getLocksOnDate(branchId: string, date: string, tableId = '*'): Promise<IStoredLock[]> {
    return this.getActiveLocks(branchId, date, tableId);
  }

  private async fetchReservationCandidates(
    branchId: string,
    date: string,
    tableId?: string,
  ): Promise<ReservationCandidate[]> {
    return this.prisma.reservation.findMany({
      where: {
        branchId,
        reservationDate: toDateOnly(date),
        status: { in: ACTIVE_RESERVATION_STATUSES },
        ...(tableId
          ? {
              OR: [
                { tableId },
                { reservationTables: { some: { tableId } } },
              ],
            }
          : {
              OR: [
                { tableId: { not: null } },
                { reservationTables: { some: {} } },
              ],
            }),
      },
      select: {
        tableId: true,
        reservationTables: { select: { tableId: true } },
        reservationTime: true,
        slotDurationMinutes: true,
      },
    });
  }

  private filterOverlappingReservationTableIds(
    reservations: ReservationCandidate[],
    startMins: number,
    duration: number,
  ): Set<string> {
    const ids = new Set<string>();
    for (const r of reservations) {
      if (isTimeRangeOverlap(startMins, duration, timeStringToMinutes(r.reservationTime), r.slotDurationMinutes)) {
        for (const id of getReservationTableIds(r)) {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  /** Khung giờ đặt sát hiện tại: khách đang ngồi bàn sẽ chưa kịp rời đi */
  private isNearNow(date: string, startMins: number, duration: number): boolean {
    const now = getLocalNow();
    return date === now.date && startMins < now.minutes + duration;
  }
}
