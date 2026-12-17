# PgBouncer (optional)

PgBouncer multiplexes many client connections onto a few PostgreSQL connections. It is **optional and off by default**.
You need it when the total of all API instances' Prisma pools (each defaults to `2 x CPUs + 1`) approaches the
database's `max_connections`, which is far more likely with many API replicas than with one. The load test in
[load-test-results.md](load-test-results.md) found the database and the Prisma pool were **not** the limit on one API
instance; PgBouncer would not have changed those numbers. Do not add it before you have a connection-count problem.

Files: [`deploy/pgbouncer/pgbouncer.ini`](../../deploy/pgbouncer/pgbouncer.ini),
[`deploy/pgbouncer/userlist.txt`](../../deploy/pgbouncer/userlist.txt) (dev credentials) and the compose override
[`docker-compose.pgbouncer.yml`](../../docker-compose.pgbouncer.yml). `docker-compose.prod.yml` is not changed; see
"Production" below.

## Which pool mode is safe: transaction pooling, and why

The row-level-security tenant context is set like this (`packages/database/src/index.ts`):

```ts
base.$transaction([
  base.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`, // true = transaction-local
  query(args),
]);
```

and `runInTenantTransaction` does the same as the first statement of an interactive transaction. `set_config(..., true)`
is the function form of `SET LOCAL`: the value exists only until the end of that transaction. PgBouncer in
`pool_mode = transaction` hands a server connection to one client for exactly the duration of a transaction and takes it
back at `COMMIT`/`ROLLBACK`. So the context is set, used and discarded inside one lease: a later client that gets the
same server connection sees no tenant, and RLS fails closed (no rows). That is why transaction pooling is safe here.

What would **not** be safe, and must not be introduced while PgBouncer is in front:

- session-level `SET app.current_tenant_id = ...` or `set_config(..., false)`: it stays on the server connection and
  the next client inherits it. This is demonstrated, not just claimed: the test below includes a negative control where a
  session-level value leaks to other clients.
- `LISTEN`/`NOTIFY`, session advisory locks (`pg_advisory_lock`), `WITH HOLD` cursors, temporary tables kept across
  transactions, `PREPARE` by name.

Things in this code base that were checked and are fine: the background-job lock uses `pg_try_advisory_xact_lock`
(transaction-scoped; the transaction stays open while the job runs, so it keeps its server connection) and billing uses
`pg_advisory_xact_lock`. Nothing uses LISTEN, session-level SET or named prepared statements.

**Migrations must not go through PgBouncer.** `prisma migrate` takes a session-level advisory lock. The schema has
`directUrl = env("DIRECT_URL")` for this: keep `DIRECT_URL` pointing at PostgreSQL itself (the compose `migrate` service
already does) and only `DATABASE_URL` at PgBouncer. Backups (`pg_dump`) also connect to PostgreSQL directly.

## Prisma connection string

```
DATABASE_URL=postgresql://lms_app:<password>@pgbouncer:6432/<db>?schema=public&pgbouncer=true&connection_limit=20
```

- `pgbouncer=true` makes Prisma stop using named prepared statements, which do not survive transaction pooling
  (without it you get `prepared statement "s0" already exists`).
- `connection_limit` is how many connections one API process opens **to PgBouncer**; that is cheap. The number of real
  PostgreSQL connections is `default_pool_size` in `pgbouncer.ini` (20 by default, per database and user), shared by every
  API instance. Size it by the database's cores (a few per core), and keep
  `default_pool_size x PgBouncer instances + reserve + other clients < max_connections`.
- If a request waits longer than `query_wait_timeout` (30 s) for a server connection the API answers with a 5xx; watch
  `SHOW POOLS` (`cl_waiting`) and `SHOW STATS` on the PgBouncer admin console (`psql -p 6432 pgbouncer`).
- Interactive transactions (`runInTenantTransaction`, the job lock) hold a server connection for their whole length, as
  they hold a pool connection today. Prisma's default 5 s interactive-transaction timeout still applies.

## Trying it (dev stack)

```bash
docker compose -f docker-compose.yml -f docker-compose.pgbouncer.yml up --build
```

The `api` service then connects to `pgbouncer:6432`; `migrate` still uses `db:5432`. The credentials in `userlist.txt` are
the dev `lms_app` password from `deploy/init-db.sql`.

## Production

`docker-compose.prod.yml` was deliberately not edited. To use PgBouncer there, add a `pgbouncer` service on the internal
network the same way as in the override above (image pinned to an exact tag, the two files mounted), point the `api`
service's `DATABASE_URL` at it with the query string above, and leave `migrate`, `backup` and `DIRECT_URL` on
`postgres:5432`. Two things differ from the dev files:

- **Credentials.** Do not copy the dev password. Put the role's SCRAM verifier in `userlist.txt` (generated at deploy
  time, not committed): `SELECT '"' || rolname || '" "' || rolpassword || '"' FROM pg_authid WHERE rolname = 'lms_app';`
  (as a superuser). Do not reuse the verifier file in git; mount it as a secret. `auth_type = scram-sha-256` matches
  PostgreSQL 16's default.
- `admin_users` / `stats_users` in the ini are `lms_app` so the console works in dev; for production use a separate
  monitoring role, or remove them.

PgBouncer's own TLS (`client_tls_*`, `server_tls_*`) is not configured: on the compose network the traffic stays inside
Docker. Turn it on if PgBouncer and PostgreSQL are on different hosts.

## How this was tested

With Docker: PostgreSQL 16 plus `edoburu/pgbouncer` (PgBouncer 1.26.1) on one network, real migrations applied through the
direct connection, the API role `lms_app` (non-superuser, no BYPASSRLS) connecting through PgBouncer with
`pool_mode = transaction`, `default_pool_size = 20`, 40 Prisma connections.

```bash
PGBOUNCER_TEST_ADMIN_URL=postgresql://postgres:<pw>@localhost:5441/lms_test \
PGBOUNCER_TEST_APP_URL=postgresql://lms_app:<pw>@localhost:6439/lms_test \
  npx vitest run test/pgbouncer-rls.test.ts       # in packages/database
```

[`packages/database/test/pgbouncer-rls.test.ts`](../../packages/database/test/pgbouncer-rls.test.ts) (skipped when the two
variables are not set) passed 6 of 6:

1. no tenant context returns no rows through the pooler (fails closed);
2. 600 concurrent queries, interleaved tenant A, tenant B and no-tenant, on shared server connections: each sees only its
   own tenant's rows, and no-tenant queries see nothing even when they reuse a connection last used by a tenant;
3. 400 concurrent queries from 40 client connections use at most 25 server connections (multiplexing is real);
4. `runInTenantTransaction`: context ends with the transaction, also after a rollback, over 50 later queries;
5. `pg_try_advisory_xact_lock` (the job lock's primitive) works and is released at commit;
6. negative control: a session-level `set_config(..., false)` does leak to later clients of the pooler.

Also checked: the compiled API starts through PgBouncer with `pgbouncer=true` and reports ready, and does not log the "row
level security is NOT enforced" warning (the role is `lms_app`).

**Not done:** the full API integration suites (they start their own embedded PostgreSQL and talk to it directly, not
through PgBouncer), a load test through PgBouncer, session pooling, PgBouncer high availability (run two behind the
proxy), and SCRAM verifier auth in production.
