import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type Redis from 'ioredis';
import { invalidate, readThrough, redisBackend, useCacheBackend } from '../src/lib/cache';
import { newRedisClient } from '../src/lib/rate-limit-store';

// Runs against a real Redis when REDIS_TEST_URL is set (e.g. redis://127.0.0.1:6391); skipped otherwise.
const url = process.env.REDIS_TEST_URL;

describe.skipIf(!url)('the read-through cache on a real Redis', () => {
  let redis: Redis;
  const ns = `t${Date.now()}`;
  beforeAll(() => {
    redis = newRedisClient(url!);
    useCacheBackend(redisBackend(redis));
  });
  afterAll(async () => {
    useCacheBackend(undefined);
    await redis.quit();
  });

  it('stores with a TTL, keeps tenants apart, and invalidates a key and a namespace', async () => {
    let loads = 0;
    expect(await readThrough('ten-a', ns, 'k', 30, async () => ({ who: 'a', n: ++loads }))).toEqual({ who: 'a', n: 1 });
    expect(await readThrough('ten-a', ns, 'k', 30, async () => ({ who: 'a', n: ++loads }))).toEqual({ who: 'a', n: 1 });
    expect(await readThrough('ten-b', ns, 'k', 30, async () => ({ who: 'b', n: ++loads }))).toEqual({ who: 'b', n: 2 });
    const ttl = await redis.ttl(`lms:cache:v1:ten-a:${ns}:k`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);

    await invalidate('ten-a', ns, 'k');
    expect(await redis.exists(`lms:cache:v1:ten-a:${ns}:k`)).toBe(0);
    expect(await redis.exists(`lms:cache:v1:ten-b:${ns}:k`)).toBe(1);

    await readThrough('ten-a', ns, 'k1', 30, async () => 1);
    await readThrough('ten-a', ns, 'k2', 30, async () => 2);
    await invalidate('ten-a', ns);
    expect(await redis.keys(`lms:cache:v1:ten-a:${ns}:*`)).toEqual([]);
    expect(await redis.exists(`lms:cache:v1:ten-b:${ns}:k`)).toBe(1);
  });
});
