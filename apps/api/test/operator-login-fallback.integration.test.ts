import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// On the default organisation's address, a platform operator super admin (an account of the operator organisation)
// can sign in even though the account is not in the default organisation. Nobody else gets that fallback.

const PASSWORD = 'CorrectHorse1!';
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;

beforeAll(async () => {
  process.env.PLATFORM_OPERATOR_TENANT = 'ops';
  process.env.DEFAULT_TENANT_SLUG = 'default-tenant';
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-op', slug: 'ops', name: 'Operator' } });
  await admin.tenant.create({ data: { id: 't-d', slug: 'default-tenant', name: 'Default' } });
  await admin.tenant.create({ data: { id: 't-y', slug: 'yale', name: 'Yale' } });
  const user = (id: string, tenantId: string, role: GlobalRole) =>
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
  await user('op-super', 't-op', 'SUPER_ADMIN');
  await user('op-teacher', 't-op', 'INSTRUCTOR');
  await user('y-admin', 't-y', 'TENANT_ADMIN');
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

const login = (email: string, password = PASSWORD, tenant?: string) => {
  const req = request(app).post('/api/v1/auth/login');
  if (tenant) req.set('x-tenant-id', tenant);
  return req.send({ email, password });
};

describe('operator super admin sign-in on the default host', () => {
  it('lets an operator super admin in and puts the session in the operator organisation', async () => {
    const res = await login('op-super@x.edu', PASSWORD, 'default-tenant');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain('"ops"');
  });

  it('refuses an operator account that is not a super admin', async () => {
    expect((await login('op-teacher@x.edu', PASSWORD, 'default-tenant')).status).toBe(401);
  });

  it('refuses another organisation’s admin', async () => {
    expect((await login('y-admin@x.edu', PASSWORD, 'default-tenant')).status).toBe(401);
  });

  it('does not apply on another organisation’s address', async () => {
    expect((await login('op-super@x.edu', PASSWORD, 'yale')).status).toBe(401);
  });

  it('still checks the password and locks the account after repeated failures', async () => {
    expect((await login('op-super@x.edu', 'wrong-Password1!', 'default-tenant')).status).toBe(401);
    let last = 401;
    for (let i = 0; i < 12 && last !== 423; i++) {
      last = (await login('op-super@x.edu', 'wrong-Password1!', 'default-tenant')).status;
    }
    expect(last).toBe(423);
    expect((await login('op-super@x.edu', PASSWORD, 'default-tenant')).status).toBe(423);
  });
});

describe('"Remember this workstation"', () => {
  const sessionCookie = (res: request.Response) =>
    (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('lms_token=') || /token/i.test(c.split('=')[0]))!;

  it('keeps the session across browser restarts by default (the cookie has an expiry)', async () => {
    const res = await login('y-admin@x.edu', PASSWORD, 'yale');
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toMatch(/Expires=/i);
  });

  it('sets a session cookie, dropped when the browser closes, when it is unchecked', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('x-tenant-id', 'yale')
      .send({ email: 'y-admin@x.edu', password: PASSWORD, rememberMe: false });
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).not.toMatch(/Expires=/i);
    expect(sessionCookie(res)).toMatch(/HttpOnly/i);
  });
});
