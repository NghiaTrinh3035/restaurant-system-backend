import type Redis from 'ioredis';

export const CACHE_PREFIX = {
  BRANCHES: 'cache:branches:',
  BRANCH_HOURS: 'cache:branch-hours:',
  LOCATIONS: 'cache:locations:',
  MENU_CATEGORIES: 'cache:menu-categories:',
  MENU_ITEMS: 'cache:menu-items:',
  PUBLIC_BRANCH_MENU: 'cache:public-branch-menu:',
  REVIEWS: 'cache:reviews:',
  STATISTICS: 'cache:statistics:',
} as const;

export const CACHE_TTL = {
  PUBLIC_BRANCH_MENU_SECONDS: 120,
  MENU_CATALOG_SECONDS: 180,
  BRANCH_LIST_SECONDS: 120,
  BRANCH_HOURS_SECONDS: 300,
  LOCATIONS_SECONDS: 1800,
  REVIEWS_SECONDS: 120,
  STATISTICS_SECONDS: 60,
} as const;

export function buildStableCacheKey(
  prefix: string,
  params?: Record<string, unknown>,
): string {
  if (!params) {
    return `${prefix}default`;
  }

  const normalizedEntries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => a.localeCompare(b));

  if (normalizedEntries.length === 0) {
    return `${prefix}default`;
  }

  const serialized = normalizedEntries
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join('&');

  return `${prefix}${serialized}`;
}

export async function getCachedJson<T>(
  redis: Redis | undefined,
  key: string,
): Promise<T | null> {
  if (!redis) return null;
  try {
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function setCachedJson(
  redis: Redis | undefined,
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  if (!redis || ttlSeconds <= 0) return;
  try {
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // Bỏ qua lỗi ghi cache để không ảnh hưởng luồng phục vụ dữ liệu chính
  }
}

export async function invalidateCacheKeys(
  redis: Redis | undefined,
  keys: string[],
): Promise<void> {
  if (!redis || keys.length === 0) return;
  try {
    await redis.del(...keys);
  } catch {
    // Bỏ qua lỗi xóa cache
  }
}

export async function invalidateCacheByPrefix(
  redis: Redis | undefined,
  prefix: string,
): Promise<void> {
  if (!redis) return;
  try {
    let cursor = '0';
    do {
      const [nextCursor, batch] = await redis.scan(
        cursor,
        'MATCH',
        `${prefix}*`,
        'COUNT',
        200,
      );
      cursor = nextCursor;
      if (batch.length > 0) {
        await redis.unlink(...batch);
      }
    } while (cursor !== '0');
  } catch {
    // Bỏ qua lỗi dọn cache theo prefix
  }
}

export async function acquireRedisLock(
  redis: Redis | undefined,
  lockKey: string,
  ttlMs: number,
): Promise<boolean> {
  if (!redis) return true;
  try {
    const result = await redis.set(
      lockKey,
      process.pid.toString(),
      'PX',
      ttlMs,
      'NX',
    );
    return result === 'OK';
  } catch {
    return false;
  }
}
