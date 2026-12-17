# Load test results (one laptop, scaled down)

**Read this first.** These are real measurements, but from a single Windows laptop that was also running a browser,
an IDE, other test suites and other agents' Docker containers while the tests ran. The load generator (k6), the API
and PostgreSQL all shared the same machine. Nothing here says anything about the 50,000 or 100,000 concurrent
exam-taker targets in [`docs/architecture/load_testing_sla.md`](../architecture/load_testing_sla.md); it only shows
where this code stops scaling first. Throughput varied up to 3x between runs of the same shape (see "Noise" below), so
treat the numbers as orders of magnitude.

Date: 2026-12-17. Script: [`deploy/loadtest/exam-load.js`](../../deploy/loadtest/exam-load.js) (k6 v2.4.0, run from a
downloaded Windows binary; k6 was not installed).

## Setup

| Part        | What                                                                                                                                                                   |
| :---------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine     | 12th Gen Core i5-12450H (8 cores / 12 threads), 15.7 GB RAM, Windows 11                                                                                                |
| API         | one Node process, `node dist/server.js` (compiled), `NODE_ENV=development`, no Redis, port 4010. Also run once with `ts-node --transpile-only` (the `npm run dev` way) |
| Database    | native PostgreSQL on the same laptop, throwaway `lms_preview` DB (the seeded demo data). API connected as the `postgres` superuser, so **RLS was not enforced**        |
| Prisma pool | default (`num_cpus * 2 + 1` = 25 connections)                                                                                                                          |
| Rate limits | lifted (`API_RATE_LIMIT_MAX`, `API_WRITE_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_MAX`), otherwise one IP would be throttled at 600 requests a minute                        |
| Users       | **one** student (`alex.chen@harvard.edu`) shared by every virtual user, one open attempt on a proctored quiz                                                           |
| Flow per VU | `GET /quizzes/:id` then `POST /proctoring/events`, then `sleep(1)`; once per VU: `POST /quizzes/:id/start` (resume) and, in the default mode, `POST /auth/login`       |
| Sampling    | `pg_stat_activity` and the API's own `/metrics` every 2 s (event-loop lag, process CPU)                                                                                |

## Fixes the script needed to run at all

1. k6 clears each VU's cookie jar between iterations by default, so the httpOnly session cookie set by the login was
   gone from the second iteration on and every `GET /quizzes/:id` was `401` (71 % "errors" in the first smoke run). Added
   `noCookiesReset: true`.
2. Added `AUTH_MODE=shared` (log in once in `setup()`, reuse the session as a Bearer token), so a run can measure the
   exam endpoints without also measuring password hashing. See "Bottleneck 1".
3. Added per-endpoint thresholds (`endpoint:auth_login`, `quiz_start`, `quiz_fetch`, `proctoring_event`) so k6 prints each
   endpoint's p95 separately.
4. The README named a rate-limit variable that does not exist (`RATE_LIMIT_LOGIN_MAX`); it is `LOGIN_RATE_LIMIT_MAX`, and
   `API_RATE_LIMIT_MAX` must be lifted too.

## Results

All with 0 % request failures unless stated. "p95" is k6's `http_req_duration` over all requests of the run. The SLA
target is p95 < 100 ms and < 0.1 % failures.

| Run                                                      | VUs | Requests/s | p95             | Failures | Notes                                                                                                                          |
| :------------------------------------------------------- | --: | ---------: | :-------------- | -------: | :----------------------------------------------------------------------------------------------------------------------------- |
| ts-node, every VU logs in, ramp 50 to 200 over 60 s      | 200 |         42 | 5.1 s           |      0 % | 211 logins averaged 4.8 s each on the server; event-loop lag p99 0.5 to 1.4 s; process CPU about 1.1 cores                     |
| same, repeated a few minutes later                       | 200 |        1.9 | 60 s (timeouts) |     50 % | the process never recovered during the run; 58 of 114 logins timed out. Machine was busier. Shows how brittle a login storm is |
| ts-node, shared login (steady state only)                | 200 |         52 | 5.0 s           |      0 % | about 1.5 cores of CPU, about 29 ms CPU per request; event-loop lag p99 0.1 to 1.1 s                                           |
| **compiled** (`node dist`), shared login                 | 200 |        114 | 1.55 s          |      0 % | roughly 2x the ts-node run. `quiz_fetch` p95 1.52 s, `proctoring_event` p95 1.58 s                                             |
| compiled, shared login, **25 VUs** (about 40 requests/s) |  25 |         40 | 177 ms          |      0 % | `quiz_fetch` p95 76 ms (inside the target), `proctoring_event` p95 197 ms (a write: outside it)                                |
| compiled, shared login, 50 VUs                           |  50 |   38 to 79 | 1.1 s           |      0 % | the same shape measured 79 requests/s in the profiling run and 38 in this one: noise from the rest of the machine              |
| compiled, shared login, 100 VUs                          | 100 |         38 | 2.5 s           |      0 % | throughput stopped growing; the extra VUs only queue                                                                           |

Read together: on this laptop one API process answers somewhere between about 40 and 110 requests per second of this
mix, and it meets the 100 ms target only up to roughly 25 virtual users (about 40 requests/s). Above that the latency
is queueing, not slower work: requests per second stay flat while VUs grow.

### Database connections ("pool saturation")

The database was not the limit. Across every run `pg_stat_activity` showed at most 17 connections from the API (the
Prisma pool allows 25, so it never filled), and at each 2-second sample at most 1 of them was `active` (nearly always
0). No request failed with a pool timeout. The Node process was saturated instead: process CPU of 1.1 to 1.5 cores
(Prisma's query engine runs on its own threads, so this is more than one core), and event-loop lag p99 of 0.1 to 1.4 s
while loaded. So on this stack the Prisma connection pool is not the first thing to tune and PgBouncer would not have
changed these numbers (see [pgbouncer.md](pgbouncer.md)).

### Where the time goes (CPU profile)

`node --cpu-prof` of the compiled API under 50 VUs for 20 s (45 s process life):

- 52 % of the process's wall time was idle; of the remaining CPU samples, about **65 % were inside Prisma's client
  JavaScript** (`@prisma/client/runtime/library.js`: building queries, serialising, parsing engine responses), not in
  PostgreSQL and not in the application's own code. bcryptjs was 4 % (the startup dummy hash and the single `setup()` login; no per-VU logins in that run).
- The tenant-isolation wrapper (`packages/database/src/index.ts`) turns every query into
  `$transaction([set_config(...), query])`. Counting `pg_stat_database` commits around single requests (the counter is
  database-wide, so other activity makes it noisy and these are indicative only) gave roughly 12 transactions for
  `GET /quizzes/:id`, 6 for `POST /quizzes/:id/start`, 5 to 7 for `POST /proctoring/events` and 7 for
  `GET /tenant/config`. Each of those is `BEGIN`, `set_config`, the query, `COMMIT` as separate round trips to the
  query engine and the database.

## Top bottlenecks, in the order they bite

1. **Password hashing blocks the event loop.** `bcryptjs` (pure JavaScript, cost 12) costs **407 ms** of CPU per
   comparison on this CPU, measured directly, and it runs on the main thread. One process can verify about 2.5 logins per
   second, and while it does, every other request on that process waits (event-loop lag of seconds, the 5 s p95 and
   the collapsed run above). Start of an exam is a login storm: 50,000 logins are about 5.6 CPU-hours of hashing.
   Options to evaluate: the native `bcrypt` package or `argon2` (hashing on libuv's thread pool instead of the loop),
   `UV_THREADPOOL_SIZE`, a dedicated login service or worker threads, longer-lived sessions so fewer logins happen at
   the start, and spreading the start time. Lowering `BCRYPT_ROUNDS` does not help existing hashes, and a lower cost
   weakens password storage; do not do that.
2. **Per-query overhead in Prisma plus the per-query tenant transaction.** About two thirds of the non-idle CPU of a
   steady exam workload is Prisma's JavaScript client, and every tenant-scoped query pays for a transaction wrapper
   (`$transaction` with a `set_config` statement). Reducing queries per request (the 12 for `GET /quizzes/:id` is the
   obvious place to look), batching several reads in one `runInTenantTransaction`, and running more API processes
   (one Node process uses essentially one core of JavaScript) are the levers. Caching helps where data is
   read-mostly (below) but cannot help the per-attempt writes.
3. **Running the API as `ts-node` costs about half the throughput** (52 vs 114 requests/s). Production images already run
   compiled code (`deploy/Dockerfile.api`); this only matters for anyone load testing `npm run dev`.
4. **One process.** The API does not cluster; scaling is by more containers behind the proxy (documented in
   [operations.md](operations.md) "Capacity notes"). Nothing here measured that.

The database, the Prisma pool and the network were not limiting at this scale.

## Redis cache effect (`GET /api/v1/tenant/config`)

A public, unauthenticated endpoint read on every page load of a login screen. Cached for 30 s in Redis (see
[cache.md](cache.md)). Same compiled build, one API process each, 50 VUs with no think time for 15 s, two rounds:

| API instance             |  Requests/s | p95 latency    |
| :----------------------- | ----------: | :------------- |
| without Redis (no cache) | 458 and 555 | 157 and 102 ms |
| with Redis (cache on)    | 901 and 915 | 72 and 77 ms   |

About 1.7 to 2x the throughput and about 40 % lower p95. After the first request the endpoint still does one tenant
lookup (so a suspension takes effect at once); the cache removes the other query and the plan-flag query. Redis was a
local Docker container, so network latency to a real Redis is not included. The cache's own metric on that instance
showed 2 misses; the rest were hits or requests that shared an in-flight lookup.

## What has not been measured

- Anything near 50,000 or 100,000 users, multiple API instances, a separate database host, a real network, TLS, the
  production Caddy proxy, Redis for rate limits under load, or the other API endpoints (course catalogue, gradebook, file
  uploads, live classes).
- RLS enforced (the preview API connects as a superuser). With `lms_app` the `set_config`/policy checks add some cost per
  query that these runs did not include.
- One shared student means one cache entry in the session cache and one hot set of rows. Many distinct users would spread
  that, and add per-user session lookups (cached 10 s per process).
- Writes at volume (many different attempts): the quiz and proctoring tables were only exercised with one open attempt.

## Reproducing

```bash
# API: compiled, rate limits lifted (the three variables below are only for load tests)
npm run build -w @enterprise-lms/api
LOGIN_RATE_LIMIT_MAX=100000 API_RATE_LIMIT_MAX=10000000 API_WRITE_RATE_LIMIT_MAX=10000000 PORT=4010 node apps/api/dist/server.js

# one student needs an OPEN attempt on a proctored quiz (a quiz at its maximum attempts answers 400 on start)
k6 run -e AUTH_MODE=shared -e BASE_URL=http://localhost:4010 -e TEST_EMAIL=<student> -e TEST_PASSWORD=<password> \
  -e QUIZ_ID=<quiz id> -e RAMP_VUS=25 -e TARGET_VUS=25 -e RAMP_UP=5s -e SUSTAINED_DURATION=30s -e RAMP_DOWN=2s \
  deploy/loadtest/exam-load.js
```

Leave out `AUTH_MODE=shared` to include the login storm. More details in [`deploy/loadtest/README.md`](../../deploy/loadtest/README.md).
