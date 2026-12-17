import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { createTenantPrismaClient, runWithTenant, TenantPrismaClient } from '../src/index';

// Opt-in: proves that PgBouncer in TRANSACTION pooling mode keeps row-level security intact.
//
//   PGBOUNCER_TEST_ADMIN_URL  superuser URL straight to PostgreSQL (migrated database; used to arrange data and to inspect)
//   PGBOUNCER_TEST_APP_URL    lms_app URL through PgBouncer (pool_mode = transaction), e.g. postgresql://lms_app:pw@localhost:6439/lms_test
//
// Skipped when they are not set. See docs/deployment/pgbouncer.md for how to start the pair with Docker.
const adminUrl = process.env.PGBOUNCER_TEST_ADMIN_URL;
const bouncerUrl = process.env.PGBOUNCER_TEST_APP_URL;
const enabled = Boolean(adminUrl && bouncerUrl);

const A = 'pgb-tenant-a';
const B = 'pgb-tenant-b';

describe.skipIf(!enabled)('row-level security through PgBouncer (transaction pooling)', () => {
  let admin: PrismaClient;
  let app: TenantPrismaClient;

  beforeAll(async () => {
    admin = new PrismaClient({ datasourceUrl: adminUrl });
    for (const [id, slug] of [
      [A, 'pgba'],
      [B, 'pgbb'],
    ]) {
      await admin.tenant.upsert({ where: { id }, update: {}, create: { id, slug, name: `Tenant ${slug}` } });
      for (let i = 0; i < 3; i++) {
        await admin.course.upsert({
          where: { id: `${slug}-c${i}` },
          update: {},
          create: { id: `${slug}-c${i}`, tenantId: id, code: `C${i}`, title: `Course ${slug} ${i}` },
        });
      }
    }
    // More Prisma connections than PgBouncer has server connections, so they really are multiplexed.
    const url = new URL(bouncerUrl!);
    url.searchParams.set('pgbouncer', 'true');
    url.searchParams.set('connection_limit', '40');
    app = createTenantPrismaClient({ datasourceUrl: url.toString() });
  }, 60_000);

  afterAll(async () => {
    await app?.base.$disconnect();
    await admin?.course.deleteMany({ where: { tenantId: { in: [A, B] } } });
    await admin?.tenant.deleteMany({ where: { id: { in: [A, B] } } });
    await admin?.$disconnect();
  }, 60_000);

  it('fails closed: no tenant context returns no rows', async () => {
    expect(await app.prisma.course.count()).toBe(0);
  });

  it('keeps tenants apart under heavy interleaved concurrency on a shared server pool', async () => {
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < 600; i++) {
      const who = i % 3 === 0 ? A : i % 3 === 1 ? B : undefined;
      jobs.push(
        (async () => {
          const run = async () => app.prisma.course.findMany({ select: { tenantId: true } });
          const rows = who ? await runWithTenant(who, run) : await run();
          if (!who)
            expect(rows).toHaveLength(0); // a connection last used by a tenant must not carry its context over
          else {
            expect(rows).toHaveLength(3);
            expect(new Set(rows.map((r) => r.tenantId))).toEqual(new Set([who]));
          }
        })()
      );
    }
    await Promise.all(jobs);
  }, 120_000);

  it('multiplexes: far fewer server connections than client connections', async () => {
    const probe = new Client({ connectionString: adminUrl });
    await probe.connect();
    try {
      let peak = 0;
      const sampler = setInterval(async () => {
        const r = await probe.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'lms_app'");
        peak = Math.max(peak, r.rows[0].n);
      }, 20);
      await Promise.all(Array.from({ length: 400 }, (_, i) => runWithTenant(i % 2 ? A : B, () => app.prisma.course.count({ where: {} }))));
      clearInterval(sampler);
      // default_pool_size 20 + reserve_pool_size 5 in deploy/pgbouncer/pgbouncer.ini
      expect(peak).toBeLessThanOrEqual(25);
    } finally {
      await probe.end();
    }
  }, 60_000);

  it('runInTenantTransaction: context lasts for the transaction only, also after a rollback', async () => {
    await expect(
      app.runInTenantTransaction(A, async (tx) => {
        expect(await tx.course.count()).toBe(3);
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    for (let i = 0; i < 50; i++) expect(await app.prisma.course.count()).toBe(0);
    const seen = await app.runInTenantTransaction(B, (tx) => tx.course.findMany({ select: { tenantId: true } }));
    expect(new Set(seen.map((r) => r.tenantId))).toEqual(new Set([B]));
  });

  it('transaction-scoped advisory locks (used by the job lock) work and are released', async () => {
    const take = () =>
      app.base.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(7420001, 4242) AS ok`;
        return row.ok;
      });
    expect(await take()).toBe(true);
    expect(await take()).toBe(true); // released with the first transaction
  });

  it('NEGATIVE CONTROL: a session-level SET leaks to other clients (why the API must never use one)', async () => {
    const setter = new Client({ connectionString: bouncerUrl });
    await setter.connect();
    await setter.query("SELECT set_config('app.current_tenant_id', 'leaked-tenant', false)"); // session scope, autocommit
    await setter.end();
    const seen: (string | null)[] = [];
    for (let i = 0; i < 30; i++) {
      const c = new Client({ connectionString: bouncerUrl });
      await c.connect();
      const r = await c.query("SELECT current_setting('app.current_tenant_id', true) AS v");
      seen.push(r.rows[0].v);
      await c.query("SELECT set_config('app.current_tenant_id', '', false)"); // clean up whatever connection we got
      await c.end();
    }
    expect(seen).toContain('leaked-tenant');
  }, 60_000);
});
