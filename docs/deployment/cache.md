# Redis read-through cache

`apps/api/src/lib/cache.ts` is a small cache for hot, read-mostly data. Redis is already part of the production stack
(shared rate limits); the cache uses the same client (`REDIS_URL`). **Without Redis there is no cache at all**: every call
runs its loader, nothing is kept in process memory, and two API instances can never disagree. Tests (`NODE_ENV=test`) get
no cache unless a test installs one.

## What is cached today

One endpoint: `GET /api/v1/tenant/config` (public; the branding and plan flags that style an organisation's login page and
decide which screens show). Key `lms:cache:v1:<tenantId>:tenant-config:v1`, TTL 30 s. It was chosen because it is read on
every page load of the login screen by anonymous visitors, is identical for all of them, and changes rarely.

What is **not** cached, on purpose: tenant resolution itself (`lookupTenant`) still runs on every request, so suspending
an organisation takes effect immediately even for a cached config (tested); anything per user; anything the learner is
graded on; the exam endpoints (their cost is per-attempt writes and per-user reads, which a shared cache does not help).

Measured effect (one API process, local Redis, no think time): about 460 to 555 requests/s without, 900 to 915 with; p95
about 100 to 157 ms without, 72 to 77 ms with. See [load-test-results.md](load-test-results.md) for the caveats.

## Rules the helper enforces

- **Tenant-scoped keys.** `readThrough(tenantId, namespace, key, ttlSeconds, load)`: the tenant id is the first part of
  every key, and the three parts may only contain `A-Z a-z 0-9 _ . -` (no `:` and no glob characters). A value outside that
  set does not make a cache entry; the loader just runs. Two different (tenant, namespace, key) triples can therefore never
  produce the same Redis key, and one tenant's invalidation can never match another tenant's keys.
- **Short TTL, required** (1 to 3600 s). Data is at most that stale even if a writer forgets to invalidate.
- **Explicit invalidation**: `invalidate(tenantId, namespace, key?)` removes one entry or a tenant's whole namespace (a
  `SCAN` by prefix, fine at this size). Call it **after** the change is committed. The writers of the cached fields do:
  `PATCH /api/v1/admin/tenant` (name, logo, colours), the operator's plan update (`PATCH /api/v1/operator/tenants/:id`: tier,
  feature flags) and billing (`applyPlan`: tier, through a webhook or `assignPlan`). In-process, a load that began before an
  invalidation does not store its (older) result. A load in **another** instance that started before the change can still
  store old data until the TTL (30 s) runs out; that window is the accepted trade.
- **Redis never breaks a request.** A Redis error runs the loader, and the cache is skipped for 5 s so a dead Redis does not
  add its 500 ms command timeout to every request. `invalidate` never throws.
- **Single flight.** Concurrent misses for one key in one process share one load.
- Values are JSON: no `Date`, `BigInt` or `Map`.

## Metrics

`lms_cache_requests_total{namespace,result}` on `/metrics`: `hit`, `miss` (loaded from the database), `coalesced` (shared a
lookup already in flight), `error` (Redis failed), `bypass` (no cache in use). A healthy cached endpoint is nearly all
`hit`/`coalesced`. `bypass` in production means `REDIS_URL` is not set or the breaker is open; `error` means Redis is
failing. (No alert rule has been written for them yet.)

The production Redis runs with `maxmemory 256mb` and `volatile-lru`; cache entries all carry a TTL, so they can be evicted,
and so can rate-limit counters (they also have TTLs). If the cache grows, give it its own Redis rather than raising the shared
one.

## Adding another cached read

1. Pick data that is the same for every user of a tenant and read-mostly.
2. Wrap the read in `readThrough(tenantId, 'my-namespace', 'key', ttl, loader)`; return `undefined` from the loader for
   "not found" (it is not stored).
3. Find **every** writer of that data and call `invalidate()` after its commit. If you cannot list them all, use a shorter
   TTL or do not cache it.
4. Add a test like `apps/api/test/tenant-config-cache.integration.test.ts`: two tenants, change behind the cache, change
   through the API, and a suspension or permission change that must still apply at once.

## Tests

- `apps/api/test/cache.test.ts` (11 tests, in-memory backend): hit/miss/coalesced metrics, no sharing between tenants,
  crafted tenant ids/keys bypass the cache, single flight, no caching of failures, TTL bounds, no-Redis behaviour, key and
  namespace invalidation leaving other tenants alone, a stale in-flight load not stored, Redis failure and recovery.
- `apps/api/test/tenant-config-cache.integration.test.ts` (5 tests, real PostgreSQL, in-memory backend): two organisations
  served their own branding and plan, the cache really serves (a change behind its back is not visible), a tenant admin's
  PATCH and an operator's plan change show at once, a suspension is reported at once, unknown organisations are not stored.
- `apps/api/test/cache-redis.test.ts`: the same helper on a real Redis (TTL set, tenants apart, invalidation of a key and
  a namespace). Skipped unless `REDIS_TEST_URL` is set, like `redis-rate-limit.test.ts`.

## Not done

Read replicas (the ROADMAP item names them next to the cache): nothing in the code reads from a replica. A replica needs
a read-only Prisma client, replica-lag handling for read-after-write (for example the tenant a user has just edited) and a
decision per endpoint; none of that exists. A course-catalogue cache was not added: it is per-user visible (enrolment and
visibility rules) and was not shown to be hot by the load test.
