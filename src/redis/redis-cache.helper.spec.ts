import {
  CACHE_PREFIX,
  acquireRedisLock,
  buildStableCacheKey,
  getCachedJson,
  invalidateCacheByPrefix,
  setCachedJson,
} from './redis-cache.helper';

describe('RedisCacheHelper (Stable Keys, Safe Parse & Pattern Invalidation)', () => {
  it('builds deterministic cache keys regardless of property insertion order', () => {
    const k1 = buildStableCacheKey(CACHE_PREFIX.MENU_ITEMS, { branchId: 'b1', categoryId: 'c1' });
    const k2 = buildStableCacheKey(CACHE_PREFIX.MENU_ITEMS, { categoryId: 'c1', branchId: 'b1' });
    expect(k1).toBe(k2);
    expect(k1).toContain('branchId=b1');
  });

  it('parses valid cached JSON, ignores corrupted JSON, and handles Redis failures gracefully', async () => {
    const mockRedis = {
      get: jest
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ ok: true }))
        .mockResolvedValueOnce('{broken-json')
        .mockRejectedValueOnce(new Error('Redis down')),
      set: jest.fn().mockResolvedValue('OK'),
      scan: jest
        .fn()
        .mockResolvedValueOnce(['0', ['cache:menu:a', 'cache:menu:b']]),
      unlink: jest.fn().mockResolvedValue(2),
    };

    expect(await getCachedJson<{ ok: boolean }>(mockRedis as never, 'k1')).toEqual({ ok: true });
    expect(await getCachedJson(mockRedis as never, 'k2')).toBeNull();
    expect(await getCachedJson(mockRedis as never, 'k3')).toBeNull();

    await setCachedJson(mockRedis as never, 'k4', { items: [1, 2] }, 60);
    expect(mockRedis.set).toHaveBeenCalledWith('k4', JSON.stringify({ items: [1, 2] }), 'EX', 60);

    await invalidateCacheByPrefix(mockRedis as never, 'cache:menu:');
    expect(mockRedis.unlink).toHaveBeenCalledWith('cache:menu:a', 'cache:menu:b');

    expect(await acquireRedisLock(mockRedis as never, 'lock:key', 5000)).toBe(true);
  });
});
