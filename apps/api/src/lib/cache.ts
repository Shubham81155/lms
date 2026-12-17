import type Redis from 'ioredis';
import { Counter } from 'prom-client';
import { registry } from './metrics';
import { logger } from './logger';
import { sharedRedis } from './rate-limit-store';

// A small read-through cache for hot, read-mostly data. Design rules:
//  - Without Redis (REDIS_URL unset, or NODE_ENV=test) there is NO cache: every call runs the loader. Nothing is
//    kept in process memory, so instances can never disagree about a value.
//  - Every key starts with the tenant id, so one organisation's entry can never be read for another.
//  - Entries are short-lived (the TTL is required) and are removed explicitly by invalidate() when the data changes.
//    Without a writer calling invalidate() the data is at most `ttlSeconds` stale.
//  - Redis trouble never fails a request: the loader runs instead, and for a few seconds the cache is skipped so a
//    dead Redis does not add its command timeout to every request.
//  - Values are stored as JSON: only cache plain data (no Date, BigInt, Map). Cache what is safe to hand to any user
//    of that tenant, never per-user data.
//
// Metric: lms_cache_requests_total{namespace,result}  result: hit | miss | coalesced (waited for another request's lookup in this process) | error | bypass (no Redis, or skipped)

export interface CacheBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(keys: string[]): Promise<void>;
  /** Keys starting with `prefix`. */
  keysWithPrefix(prefix: string): Promise<string[]>;
}

const requests = new Counter({
  name: 'lms_cache_requests_total',
  help: 'Read-through cache lookups by namespace: hit, miss (loaded from the database), coalesced (shared a lookup already in flight), error (Redis failed) or bypass (no cache in use).',
  labelNames: ['namespace', 'result'],
  registers: [registry],
});

const PREFIX = 'lms:cache:v1:';
// No ':' (the separator) and no glob characters, so two different (tenant, namespace, key) triples can never make the same
// Redis key and a prefix scan can never match more than it names.
const SAFE = /^[A-Za-z0-9_.-]{1,200}$/;
const BREAKER_MS = 5_000;

export function redisBackend(r: Redis): CacheBackend {
  return {
    get: (key) => r.get(key),
    set: async (key, value, ttl) => {
      await r.set(key, value, 'EX', ttl);
    },
    del: async (keys) => {
      if (keys.length) await r.del(...keys);
    },
    keysWithPrefix: async (prefix) => {
      const found: string[] = [];
      let cursor = '0';
      do {
        const [next, batch] = await r.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 500);
        cursor = next;
        found.push(...batch);
      } while (cursor !== '0');
      return found;
    },
  };
}

let override: CacheBackend | null | undefined; // tests; undefined = use Redis when there is one
let downUntil = 0;
let redisBackendCache: { client: Redis; backend: CacheBackend } | null = null;

/** Tests: use this backend (or none, with null) instead of Redis. Call with undefined to go back to Redis. */
export function useCacheBackend(backend: CacheBackend | null | undefined): void {
  override = backend;
  downUntil = 0;
  inFlight.clear();
}

function backend(): CacheBackend | null {
  if (override !== undefined) return override;
  const client = sharedRedis();
  if (!client) return null;
  if (redisBackendCache?.client !== client) redisBackendCache = { client, backend: redisBackend(client) };
  return redisBackendCache.backend;
}

function keyOf(tenantId: string, namespace: string, key: string): string | null {
  if (!SAFE.test(tenantId) || !SAFE.test(namespace) || !SAFE.test(key)) return null;
  return `${PREFIX}${tenantId}:${namespace}:${key}`;
}

const inFlight = new Map<string, Promise<unknown>>();
// Bumped by every invalidate() in this process: a load that started before one must not store its (possibly old) result.
let invalidations = 0;

/**
 * Returns the cached value for (tenant, namespace, key), or runs `load`, stores its result for `ttlSeconds` and
 * returns it. Concurrent misses in one process share a single `load`. A `load` that throws is not cached and the error
 * reaches the caller; `undefined` results are not cached.
 */
export async function readThrough<T>(
  tenantId: string,
  namespace: string,
  key: string,
  ttlSeconds: number,
  load: () => Promise<T>
): Promise<T> {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 3600) throw new Error('cache TTL must be 1..3600 seconds');
  const full = keyOf(tenantId, namespace, key);
  const b = backend();
  if (!b || !full || Date.now() < downUntil) {
    requests.inc({ namespace, result: 'bypass' });
    return load();
  }

  const pending = inFlight.get(full) as Promise<T> | undefined;
  if (pending) {
    requests.inc({ namespace, result: 'coalesced' });
    return pending;
  }
  const run = (async () => {
    try {
      const hit = await b.get(full);
      if (hit !== null) {
        requests.inc({ namespace, result: 'hit' });
        return JSON.parse(hit) as T;
      }
    } catch (err) {
      trip(err);
      requests.inc({ namespace, result: 'error' });
      return load();
    }
    requests.inc({ namespace, result: 'miss' });
    const startedAt = invalidations;
    const value = await load();
    if (value !== undefined && startedAt === invalidations) {
      try {
        await b.set(full, JSON.stringify(value), ttlSeconds);
      } catch (err) {
        trip(err);
      }
    }
    return value;
  })();
  inFlight.set(full, run);
  try {
    return await run;
  } finally {
    inFlight.delete(full);
  }
}

function trip(err: unknown): void {
  downUntil = Date.now() + BREAKER_MS;
  logger.warn({ err }, 'cache unavailable; reading through to the database for a few seconds');
}

/**
 * Removes one entry, or with no `key` every entry of the namespace, for one tenant. Call it AFTER the change has been
 * committed. Never throws: the entry then simply expires by its TTL.
 */
export async function invalidate(tenantId: string, namespace: string, key?: string): Promise<void> {
  invalidations++;
  const b = backend();
  if (!b) return;
  try {
    if (key !== undefined) {
      const full = keyOf(tenantId, namespace, key);
      if (full) await b.del([full]);
    } else if (SAFE.test(tenantId) && SAFE.test(namespace)) {
      await b.del(await b.keysWithPrefix(`${PREFIX}${tenantId}:${namespace}:`));
    }
  } catch (err) {
    trip(err);
  }
}
