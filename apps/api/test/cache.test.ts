import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { invalidate, readThrough, useCacheBackend, type CacheBackend } from '../src/lib/cache';
import { registry } from '../src/lib/metrics';

/** In-memory stand-in for Redis that records TTLs and can be told to fail. */
function fakeBackend() {
  const store = new Map<string, { value: string; ttl: number }>();
  const state = { failing: false, gets: 0 };
  const guard = () => {
    if (state.failing) throw new Error('redis down');
  };
  const backend: CacheBackend = {
    async get(key) {
      guard();
      state.gets++;
      return store.get(key)?.value ?? null;
    },
    async set(key, value, ttl) {
      guard();
      store.set(key, { value, ttl });
    },
    async del(keys) {
      guard();
      for (const k of keys) store.delete(k);
    },
    async keysWithPrefix(prefix) {
      guard();
      return [...store.keys()].filter((k) => k.startsWith(prefix));
    },
  };
  return { backend, store, state };
}

const counter = async (namespace: string, result: string) => {
  const m = (await registry.getMetricsAsJSON()).find((x) => x.name === 'lms_cache_requests_total');
  return (
    (m?.values as { labels: Record<string, string>; value: number }[] | undefined)?.find(
      (v) => v.labels.namespace === namespace && v.labels.result === result
    )?.value ?? 0
  );
};

let fake: ReturnType<typeof fakeBackend>;
beforeEach(() => {
  fake = fakeBackend();
  useCacheBackend(fake.backend);
});
afterAll(() => useCacheBackend(undefined));

describe('readThrough', () => {
  it('loads once, then serves the stored value, and counts hits and misses', async () => {
    let loads = 0;
    const load = async () => ({ n: ++loads });
    const hits = await counter('t1', 'hit');
    const misses = await counter('t1', 'miss');
    expect(await readThrough('ten-a', 't1', 'k', 30, load)).toEqual({ n: 1 });
    expect(await readThrough('ten-a', 't1', 'k', 30, load)).toEqual({ n: 1 });
    expect(loads).toBe(1);
    expect(await counter('t1', 'miss')).toBe(misses + 1);
    expect(await counter('t1', 'hit')).toBe(hits + 1);
    expect([...fake.store.values()][0].ttl).toBe(30);
  });

  it('never shares an entry between tenants', async () => {
    expect(await readThrough('ten-a', 'cfg', 'v1', 30, async () => 'A-data')).toBe('A-data');
    expect(await readThrough('ten-b', 'cfg', 'v1', 30, async () => 'B-data')).toBe('B-data');
    expect(await readThrough('ten-a', 'cfg', 'v1', 30, async () => 'wrong')).toBe('A-data');
    expect(await readThrough('ten-b', 'cfg', 'v1', 30, async () => 'wrong')).toBe('B-data');
    // every stored key names its tenant
    for (const key of fake.store.keys()) expect(key).toMatch(/:ten-[ab]:cfg:v1$/);
    expect(fake.store.size).toBe(2);
  });

  it("does not let one tenant name another tenant's key through a crafted tenant id, namespace or key", async () => {
    await readThrough('ten-a', 'cfg', 'v1', 30, async () => 'A-data');
    // These would collide with or glob over ten-a's entry if they were used as-is; they bypass the cache instead.
    for (const [t, n, k] of [
      ['ten-a:cfg:v1', 'x', 'y'],
      ['ten-*', 'cfg', 'v1'],
      ['ten-b', 'cfg:v1', 'x*'],
      ['', 'cfg', 'v1'],
    ]) {
      let loads = 0;
      await readThrough(t, n, k, 30, async () => ++loads);
      await readThrough(t, n, k, 30, async () => ++loads);
      expect(loads).toBe(2);
    }
    expect(fake.store.size).toBe(1);
  });

  it('shares one load between concurrent misses', async () => {
    let loads = 0;
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return ++loads;
    };
    const coalesced = await counter('c', 'coalesced');
    const results = await Promise.all(Array.from({ length: 10 }, () => readThrough('ten-a', 'c', 'k', 30, slow)));
    expect(await counter('c', 'coalesced')).toBe(coalesced + 9);
    expect(new Set(results)).toEqual(new Set([1]));
    expect(loads).toBe(1);
  });

  it('does not cache undefined or a failing loader', async () => {
    expect(await readThrough('ten-a', 'c', 'u', 30, async () => undefined)).toBeUndefined();
    await expect(readThrough('ten-a', 'c', 'e', 30, async () => Promise.reject(new Error('db')))).rejects.toThrow('db');
    expect(fake.store.size).toBe(0);
  });

  it('rejects a missing or oversized TTL', async () => {
    for (const ttl of [0, -1, 1.5, 3601]) await expect(readThrough('ten-a', 'c', 'k', ttl, async () => 1)).rejects.toThrow('TTL');
  });
});

describe('without a cache backend', () => {
  it('runs the loader every time and counts a bypass', async () => {
    useCacheBackend(null);
    let loads = 0;
    const bypass = await counter('nb', 'bypass');
    await readThrough('ten-a', 'nb', 'k', 30, async () => ++loads);
    await readThrough('ten-a', 'nb', 'k', 30, async () => ++loads);
    expect(loads).toBe(2);
    expect(await counter('nb', 'bypass')).toBe(bypass + 2);
  });

  it('is what the test environment gets by default (no REDIS_URL)', async () => {
    useCacheBackend(undefined);
    let loads = 0;
    await readThrough('ten-a', 'nr', 'k', 30, async () => ++loads);
    await readThrough('ten-a', 'nr', 'k', 30, async () => ++loads);
    expect(loads).toBe(2);
  });
});

describe('invalidate', () => {
  it('removes one key, or a whole namespace of one tenant only', async () => {
    for (const t of ['ten-a', 'ten-b']) for (const k of ['k1', 'k2']) await readThrough(t, 'ns', k, 30, async () => `${t}-${k}`);
    await readThrough('ten-a', 'other', 'k1', 30, async () => 'other');
    expect(fake.store.size).toBe(5);

    await invalidate('ten-a', 'ns', 'k1');
    expect(fake.store.size).toBe(4);
    expect(await readThrough('ten-a', 'ns', 'k1', 30, async () => 'fresh')).toBe('fresh');

    await invalidate('ten-a', 'ns');
    expect([...fake.store.keys()].some((k) => k.includes(':ten-a:ns:'))).toBe(false);
    expect([...fake.store.keys()].filter((k) => k.includes(':ten-b:ns:'))).toHaveLength(2); // the other tenant is untouched
    expect([...fake.store.keys()].some((k) => k.includes(':ten-a:other:'))).toBe(true); // so is another namespace
  });

  it('a load that was running while the data was invalidated does not store its old result', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loading = readThrough('ten-a', 'ns', 'k', 30, async () => {
      await gate;
      return 'old';
    });
    await new Promise((r) => setTimeout(r, 5));
    await invalidate('ten-a', 'ns', 'k');
    release();
    expect(await loading).toBe('old'); // the caller still gets what it loaded
    expect(fake.store.size).toBe(0); // but it is not kept
  });
});

describe('when Redis fails', () => {
  it('reads through to the loader, skips the cache for a while, and recovers', async () => {
    fake.state.failing = true;
    let loads = 0;
    const errors = await counter('ft', 'error');
    expect(await readThrough('ten-a', 'ft', 'k', 30, async () => ++loads)).toBe(1);
    expect(await counter('ft', 'error')).toBe(errors + 1);
    const getsBefore = fake.state.gets;
    // the breaker is open: no further calls to Redis
    expect(await readThrough('ten-a', 'ft', 'k', 30, async () => ++loads)).toBe(2);
    expect(fake.state.gets).toBe(getsBefore);
    await expect(invalidate('ten-a', 'ft', 'k')).resolves.toBeUndefined(); // never throws
    useCacheBackend(fake.backend); // (resets the breaker, as the passage of time does)
    fake.state.failing = false;
    expect(await readThrough('ten-a', 'ft', 'k', 30, async () => ++loads)).toBe(3);
    expect(await readThrough('ten-a', 'ft', 'k', 30, async () => ++loads)).toBe(3);
  });
});
