import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';
import type { CacheBackend } from '../src/lib/cache';

// GET /api/v1/tenant/config is cached (lib/cache.ts). Real database, in-memory stand-in for Redis.

const PASSWORD = 'CorrectHorse1!';
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
const store = new Map<string, string>();

const backend: CacheBackend = {
  get: async (k) => store.get(k) ?? null,
  set: async (k, v) => void store.set(k, v),
  del: async (keys) => void keys.forEach((k) => store.delete(k)),
  keysWithPrefix: async (p) => [...store.keys()].filter((k) => k.startsWith(p)),
};

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-op', slug: 'ops', name: 'Operator', tier: 'ENTERPRISE' } });
  await admin.tenant.create({ data: { id: 't-a', slug: 'alpha', name: 'Alpha U', primaryColor: '#111111', tier: 'STARTER' } });
  await admin.tenant.create({ data: { id: 't-b', slug: 'beta', name: 'Beta U', primaryColor: '#222222', tier: 'ENTERPRISE' } });
  const user = (id: string, tenantId: string, role: 'SUPER_ADMIN' | 'TENANT_ADMIN') =>
    admin.user.create({
      data: {
        id,
        tenantId,
        email: `${id}@x.edu`,
        firstName: id,
        lastName: 'L',
        role,
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        emailVerified: true,
      },
    });
  await user('operator', 't-op', 'SUPER_ADMIN');
  await user('a-admin', 't-a', 'TENANT_ADMIN');
  process.env.PLATFORM_OPERATOR_TENANT = 'ops';
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  (await import('../src/lib/cache.js')).useCacheBackend(backend);
}, 240_000);

afterAll(async () => {
  (await import('../src/lib/cache.js')).useCacheBackend(undefined);
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

const config = (slug: string) => request(app).get('/api/v1/tenant/config').set('x-tenant-id', slug);
const as = async (who: string, tenant: string) => {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', tenant)
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status).toBe(200);
  return agent;
};

describe('GET /api/v1/tenant/config with the cache on', () => {
  it('serves each organisation its own branding and plan flags, from the cache after the first read', async () => {
    store.clear();
    for (let i = 0; i < 3; i++) {
      const a = await config('alpha');
      const b = await config('beta');
      expect(a.body).toMatchObject({ tenantId: 't-a', name: 'Alpha U', theme: { primaryColor: '#111111' }, features: { sso: false } });
      expect(b.body).toMatchObject({ tenantId: 't-b', name: 'Beta U', theme: { primaryColor: '#222222' }, features: { sso: true } });
    }
    expect([...store.keys()].sort()).toEqual(['lms:cache:v1:t-a:tenant-config:v1', 'lms:cache:v1:t-b:tenant-config:v1']);
    // The entry really is what is served: change the row behind the cache's back and the old value is still returned.
    await admin.tenant.update({ where: { id: 't-a' }, data: { name: 'Changed Directly' } });
    expect((await config('alpha')).body.name).toBe('Alpha U');
    expect((await config('beta')).body.name).toBe('Beta U');
  });

  it("shows a tenant admin's branding change at once (PATCH /admin/tenant invalidates)", async () => {
    const adminAgent = await as('a-admin', 'alpha');
    expect((await config('alpha')).body.name).toBe('Alpha U');
    const res = await adminAgent.patch('/api/v1/admin/tenant').send({ name: 'Alpha University', primaryColor: '#abcdef' });
    expect(res.status).toBe(200);
    const after = await config('alpha');
    expect(after.body).toMatchObject({ name: 'Alpha University', theme: { primaryColor: '#abcdef' } });
    expect((await config('beta')).body.name).toBe('Beta U'); // the other organisation is untouched
  });

  it("shows an operator's plan change at once (tier and feature flags)", async () => {
    expect((await config('alpha')).body.features).toMatchObject({ sso: false, scim: false });
    const op = await as('operator', 'ops');
    const res = await op.patch('/api/v1/operator/tenants/t-a').send({ tier: 'ENTERPRISE' });
    expect(res.status).toBe(200);
    expect((await config('alpha')).body.features).toMatchObject({ sso: true, scim: true });
  });

  it('a suspension is still reported at once, although the config is cached', async () => {
    expect((await config('beta')).status).toBe(200);
    await admin.tenant.update({ where: { id: 't-b' }, data: { status: 'SUSPENDED' } });
    const res = await config('beta');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('TENANT_SUSPENDED');
    await admin.tenant.update({ where: { id: 't-b' }, data: { status: 'ACTIVE' } });
    expect((await config('beta')).status).toBe(200);
  });

  it('unknown organisations are 404 and nothing is stored for them', async () => {
    const before = store.size;
    expect((await config('nobody')).status).toBe(404);
    expect(store.size).toBe(before);
  });
});
