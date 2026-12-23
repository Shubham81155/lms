import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Money must not be taken for nothing: deletion ends the subscription, a paid checkout is never replaced, events that
// arrive late or for an unknown subscription are handled, and the operator can end or restart a payment lapse.

const PASSWORD = 'CorrectHorse1!';
const WEBHOOK_SECRET = 'whsec-test-secret-1234';
const DAY = 86_400_000;
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let billing: typeof import('../src/lib/billing.js');
let invoiceLib: typeof import('../src/lib/billing-invoice.js');
let rzp: typeof import('../src/lib/razorpay.js');
let jobs: typeof import('../src/lib/offboarding.js');
let trial: typeof import('../src/lib/trial.js');
let op: ReturnType<typeof request.agent>;
const outbox: { to: string; subject: string; text: string }[] = [];

/** The fake Razorpay: subscriptions by id, and switches that make a call fail. */
const subs = new Map<string, { status: string; paidCount: number }>();
const down = { createPlan: false, cancel: false, fetch: false };
let calls: string[] = [];
let seq = 0;

beforeAll(async () => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_keyid1';
  process.env.RAZORPAY_KEY_SECRET = 'rzp-test-secret-1';
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.SELLER_STATE_CODE = '27';
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-op', slug: 'ops', name: 'Operator', tier: 'ENTERPRISE' } });
  await person('operator', 't-op', 'SUPER_ADMIN');
  process.env.PLATFORM_OPERATOR_TENANT = 'ops';
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  billing = await import('../src/lib/billing.js');
  invoiceLib = await import('../src/lib/billing-invoice.js');
  rzp = await import('../src/lib/razorpay.js');
  jobs = await import('../src/lib/offboarding.js');
  trial = await import('../src/lib/trial.js');
  const storage = await import('../src/lib/storage.js');
  storage.setStorageDriver(storage.localDriver(fs.mkdtempSync(path.join(os.tmpdir(), 'lms-fix-billing-'))));
  (await import('../src/lib/mailer.js')).setMailer({
    async send(m) {
      outbox.push(m);
    },
  });
  rzp.setRazorpayClient({
    async createPlan() {
      if (down.createPlan) throw new Error('razorpay down');
      return { id: `plan_${++seq}` };
    },
    async createSubscription() {
      const id = `sub_new_${++seq}`;
      subs.set(id, { status: 'created', paidCount: 0 });
      return { id, shortUrl: `https://rzp.io/i/${id}` };
    },
    async cancelSubscription(id) {
      const s = subs.get(id);
      if (down.cancel || !s || s.status === 'cancelled') throw new Error('not cancellable');
      s.status = 'cancelled';
      calls.push(`cancel:${id}`);
    },
    async cancelScheduledChanges() {},
    async fetchSubscription(id) {
      if (down.fetch) throw new Error('razorpay down');
      return subs.get(id) ?? null;
    },
  });
  op = await login('operator', 'ops');
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

beforeEach(() => {
  Object.assign(down, { createPlan: false, cancel: false, fetch: false });
  calls = [];
  outbox.length = 0;
});

const person = (id: string, tenantId: string, role: 'SUPER_ADMIN' | 'TENANT_ADMIN') =>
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

async function login(who: string, slug: string) {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', slug)
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login as ${who}`).toBe(200);
  return agent;
}

/** An organisation with an administrator and, when `status` is given, a subscription `sub_<id>` known to Razorpay. */
async function org(id: string, status?: string, atRazorpay = 'active', extra: Record<string, unknown> = {}) {
  await admin.tenant.create({ data: { id, slug: id, name: `Org ${id}`, tier: 'STARTER' } });
  await person(`${id}-admin`, id, 'TENANT_ADMIN');
  await admin.billingProfile.create({ data: { tenantId: id, legalName: 'Org Ltd', address: '1 Road, Pune', stateCode: '27' } });
  if (!status) return;
  subs.set(`sub_${id}`, { status: atRazorpay, paidCount: atRazorpay === 'created' ? 0 : 1 });
  await admin.subscription.create({
    data: { tenantId: id, planId: 'plan-growth', interval: 'MONTH', seats: 5, status, razorpaySubscriptionId: `sub_${id}`, ...extra },
  });
}
const tenantOf = (id: string) => admin.tenant.findUnique({ where: { id } });
const subOf = (id: string) => admin.subscription.findUnique({ where: { tenantId: id } });

const T0 = Math.floor(Date.now() / 1000) - 10_000;
function event(type: string, tenantId: string, at: number, opts: { sub?: string; payment?: string } = {}) {
  const body = JSON.stringify({
    event: type,
    created_at: T0 + at,
    n: ++seq,
    payload: {
      subscription: { entity: { id: opts.sub ?? `sub_${tenantId}`, notes: { tenantId } } },
      ...(opts.payment ? { payment: { entity: { id: opts.payment, amount: 99_900, currency: 'INR' } } } : {}),
    },
  });
  return request(app)
    .post('/api/v1/billing/webhook')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', rzp.signWebhook(WEBHOOK_SECRET, body))
    .send(body);
}

describe('deleting an organisation that pays', () => {
  const due = (id: string) =>
    admin.tenant.update({
      where: { id },
      data: { deletionRequestedAt: new Date(Date.now() - 60_000), deletionScheduledAt: new Date(Date.now() - 1000) },
    });

  it('ends the subscription first, deletes nothing while Razorpay fails, and keeps the invoices', async () => {
    await org('del-a', 'ACTIVE');
    await event('subscription.charged', 'del-a', 0, { payment: 'pay_del_a' });
    await due('del-a');
    down.cancel = true;
    expect((await jobs.runOffboardingJobs()).deleted).toBe(0);
    expect(await tenantOf('del-a')).not.toBeNull();
    expect(await subOf('del-a')).toMatchObject({ status: 'ACTIVE' });

    down.cancel = false;
    expect((await jobs.runOffboardingJobs()).deleted).toBe(1);
    expect(calls).toEqual(['cancel:sub_del-a']);
    expect(await tenantOf('del-a')).toBeNull();
    expect(await subOf('del-a')).toBeNull();
    expect(await admin.invoice.count({ where: { tenantId: 'del-a' } })).toBe(1);
  });

  it('closes an unpaid checkout too, and accepts a subscription Razorpay has already ended or does not know', async () => {
    await org('del-b', 'PENDING', 'created');
    await org('del-c', 'PAST_DUE', 'cancelled');
    await org('del-d', 'ACTIVE');
    subs.delete('sub_del-d');
    for (const id of ['del-b', 'del-c', 'del-d']) await due(id);
    expect((await jobs.runOffboardingJobs()).deleted).toBe(3);
    expect(calls).toEqual(['cancel:sub_del-b']);
  });

  it('takes a new final export instead of one from a deletion that was cancelled', async () => {
    await org('del-e');
    const old = await admin.tenantExport.create({
      data: {
        tenantId: 'del-e',
        isFinal: true,
        status: 'READY',
        storageKey: 'exports/old.zip',
        createdAt: new Date(Date.now() - 30 * DAY),
      },
    });
    await due('del-e');
    expect((await jobs.runOffboardingJobs()).deleted).toBe(1);
    const tomb = await admin.tenantDeletion.findUniqueOrThrow({ where: { tenantId: 'del-e' } });
    expect(tomb.finalExportId).not.toBe(old.id);
  });
});

describe('subscribing again', () => {
  const again = async (id: string) =>
    (await login(`${id}-admin`, id)).post('/api/v1/billing/subscribe').send({ planId: 'plan-growth', interval: 'MONTH', seats: 5 });

  it('refuses while the earlier payment is in, or when that cannot be checked', async () => {
    for (const status of ['authenticated', 'active']) {
      await org(`again-${status}`, 'PENDING', status);
      const res = await again(`again-${status}`);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PAYMENT_IN_PROGRESS');
      expect(await subOf(`again-${status}`)).toMatchObject({ status: 'PENDING', razorpaySubscriptionId: `sub_again-${status}` });
    }
    await org('again-x', 'PENDING', 'created');
    down.fetch = true;
    expect((await again('again-x')).body.code).toBe('PAYMENT_STATE_UNKNOWN');
    down.fetch = false;
    down.cancel = true;
    expect((await again('again-x')).body.code).toBe('PAYMENT_STATE_UNKNOWN');
    expect(await subOf('again-x')).toMatchObject({ razorpaySubscriptionId: 'sub_again-x' });
    expect(calls).toEqual([]);
  });

  it('replaces an unpaid one, and keeps it when the plan cannot be registered', async () => {
    await org('again-y', 'PENDING', 'created');
    await admin.plan.update({ where: { id: 'plan-growth' }, data: { razorpayMonthlyPlanId: null } });
    down.createPlan = true;
    expect((await again('again-y')).status).toBe(500);
    expect(await subOf('again-y')).toMatchObject({ status: 'PENDING', razorpaySubscriptionId: 'sub_again-y' });
    expect(calls).toEqual([]);
    down.createPlan = false;
    expect((await again('again-y')).status).toBe(201);
    expect(calls).toEqual(['cancel:sub_again-y']);
    expect((await subOf('again-y'))!.razorpaySubscriptionId).toMatch(/^sub_new_/);
  });

  it('the cancellation of a checkout that was never paid does not make an active organisation read-only', async () => {
    await org('again-z', 'PENDING', 'created');
    expect((await event('subscription.cancelled', 'again-z', 1)).body.data.status).toBe('handled');
    expect((await tenantOf('again-z'))!.status).toBe('ACTIVE');
    expect(await subOf('again-z')).toBeNull();
  });

  it('does not keep a Razorpay plan registered at a price that changed meanwhile', async () => {
    await org('price-a');
    await admin.plan.update({ where: { id: 'plan-growth' }, data: { razorpayMonthlyPlanId: null } });
    const before = await admin.plan.findUniqueOrThrow({ where: { id: 'plan-growth' } });
    const client = rzp.razorpay();
    const original = client.createPlan;
    client.createPlan = async (i) => {
      await admin.plan.update({ where: { id: 'plan-growth' }, data: { monthlyPaise: before.monthlyPaise + 100 } });
      return original(i);
    };
    try {
      expect((await again('price-a')).body.code).toBe('PLAN_PRICE_CHANGED');
    } finally {
      client.createPlan = original;
      expect((await admin.plan.findUniqueOrThrow({ where: { id: 'plan-growth' } })).razorpayMonthlyPlanId).toBeNull();
      await admin.plan.update({ where: { id: 'plan-growth' }, data: { monthlyPaise: before.monthlyPaise } });
    }
  });
});

describe('webhook order', () => {
  it('a late "payment failing" does not undo the charge that followed it', async () => {
    await org('ord-a', 'ACTIVE');
    await event('subscription.charged', 'ord-a', 200, { payment: 'pay_ord_1' });
    expect((await event('subscription.pending', 'ord-a', 100)).body.data.status).toBe('ignored');
    expect(await subOf('ord-a')).toMatchObject({ status: 'ACTIVE', pastDueSince: null });
    // A newer one counts, and so does an event of the same second.
    await event('subscription.pending', 'ord-a', 300);
    expect(await subOf('ord-a')).toMatchObject({ status: 'PAST_DUE' });
    // An older charge arriving now is invoiced but does not reopen it; one of the same second does.
    await event('subscription.charged', 'ord-a', 250, { payment: 'pay_ord_2' });
    expect(await subOf('ord-a')).toMatchObject({ status: 'PAST_DUE' });
    expect(await admin.invoice.count({ where: { tenantId: 'ord-a' } })).toBe(2);
    await event('subscription.charged', 'ord-a', 300, { payment: 'pay_ord_3' });
    expect(await subOf('ord-a')).toMatchObject({ status: 'ACTIVE' });
  });

  it('records a charge for a subscription nobody has', async () => {
    await org('ord-b', 'ACTIVE');
    const res = await event('subscription.charged', 'ord-b', 1, { sub: 'sub_gone', payment: 'pay_lost' });
    expect(res.body.data.status).toBe('ignored');
    const where = { action: 'BILLING_CHARGE_UNMATCHED', resourceId: 'ord-b' };
    expect((await admin.auditLog.findMany({ where })).map((a) => a.tenantId).sort()).toEqual(['ord-b', 't-op']);
    await event('subscription.charged', 'no-such-org', 1, { payment: 'pay_lost_2' });
    expect(await admin.auditLog.count({ where: { ...where, resourceId: 'no-such-org' } })).toBe(1);
  });
});

describe('a payment lapse', () => {
  const longAgo = () => new Date(Date.now() - 30 * DAY);

  it('is mailed as a payment problem, and the operator reopening the organisation gives a new grace period', async () => {
    await org('lap-a', 'PAST_DUE', 'pending', { pastDueSince: longAgo() });
    await billing.runBillingJob();
    expect((await tenantOf('lap-a'))!.status).toBe('TRIAL');
    expect(outbox.filter((m) => m.to === 'lap-a-admin@x.edu')).toHaveLength(1);
    expect(outbox[0].subject).toContain('payment is overdue');

    expect((await op.post('/api/v1/operator/tenants/lap-a/trial/convert')).status).toBe(200);
    await billing.runBillingJob();
    expect((await tenantOf('lap-a'))!.status).toBe('ACTIVE');
    await billing.runBillingJob(new Date(Date.now() + 8 * DAY));
    expect((await tenantOf('lap-a'))!.status).toBe('TRIAL');

    outbox.length = 0;
    await trial.runTrialJob(new Date(Date.now() + 40 * DAY));
    expect((await tenantOf('lap-a'))!.status).toBe('SUSPENDED');
    const mail = outbox.find((m) => m.to === 'lap-a-admin@x.edu')!;
    expect(mail.text).toContain('subscription');
    expect(mail.text).not.toContain('trial');
    const entry = await admin.auditLog.findFirstOrThrow({ where: { tenantId: 'lap-a', action: 'TENANT_SUSPENDED' } });
    expect(entry.diffJson).toMatchObject({ reason: 'PAYMENT_LAPSED' });

    expect((await op.patch('/api/v1/operator/tenants/lap-a/status').send({ status: 'ACTIVE' })).status).toBe(200);
    await billing.runBillingJob();
    expect((await tenantOf('lap-a'))!.status).toBe('ACTIVE');
  });

  it('the operator can cancel the subscription and then assign a plan', async () => {
    await org('lap-b', 'PAST_DUE', 'pending', { pastDueSince: longAgo() });
    const cancel = () => op.post('/api/v1/operator/organizations/lap-b/subscription/cancel');
    const own = await login('lap-b-admin', 'lap-b');
    expect((await own.post('/api/v1/operator/organizations/lap-b/subscription/cancel')).status).toBe(403);
    down.cancel = true;
    const failed = await cancel();
    expect([failed.status, failed.body.code]).toEqual([502, 'PAYMENT_PROVIDER_FAILED']);
    expect(await subOf('lap-b')).toMatchObject({ status: 'PAST_DUE' });
    down.cancel = false;
    expect((await cancel()).status).toBe(200);
    expect(await subOf('lap-b')).toMatchObject({ status: 'CANCELLED', pastDueSince: null });
    expect((await tenantOf('lap-b'))!.status).toBe('TRIAL'); // read-only
    expect((await cancel()).body.code).toBe('NO_SUBSCRIPTION');
    expect(await admin.auditLog.count({ where: { action: 'SUBSCRIPTION_CANCELLED_BY_OPERATOR', resourceId: 'lap-b' } })).toBe(2);

    expect((await op.post('/api/v1/operator/organizations/lap-b/plan').send({ planId: 'plan-growth' })).status).toBe(200);
    expect((await tenantOf('lap-b'))!.status).toBe('ACTIVE');
    expect((await own.get('/api/v1/billing')).body.data).toMatchObject({ status: 'ACTIVE', assignedByOperator: true });
    expect((await cancel()).body.code).toBe('SUBSCRIPTION_NOT_PAID_ONLINE');
  });

  it('support access can still be withdrawn while the organisation is read-only', async () => {
    await org('lap-c', 'PAST_DUE', 'pending', { pastDueSince: longAgo() });
    const own = await login('lap-c-admin', 'lap-c');
    const pass = await admin.supportPass.create({
      data: { tenantId: 'lap-c', reason: 'Help', grantedByEmail: 'x@x.edu', expiresAt: new Date(Date.now() + DAY) },
    });
    await billing.runBillingJob();
    expect((await own.post('/api/v1/courses').send({})).status).toBe(402);
    expect((await own.post(`/api/v1/support/passes/${pass.id}/revoke`)).status).toBe(200);
    expect((await admin.supportPass.findUniqueOrThrow({ where: { id: pass.id } })).revokedAt).not.toBeNull();
  });
});

describe('GST invoices', () => {
  it('numbers have at most 16 characters', () => {
    expect(invoiceLib.formatInvoiceNumber('2026-27', 1)).toBe('INV/26-27/000001');
    expect(invoiceLib.formatInvoiceNumber('2026-27', 999_999)).toHaveLength(16);
  });

  it('CGST and SGST are equal and the parts add up, for every amount', () => {
    for (let total = 99_800; total < 100_100; total++) {
      const s = invoiceLib.computeGst(total, '27', '27');
      expect(s.cgstPaise).toBe(s.sgstPaise);
      expect(s.taxablePaise + s.cgstPaise + s.sgstPaise).toBe(total);
    }
  });

  it('prints accented names and wraps long lines', () => {
    const text = invoiceLib.textPdf([{ text: 'Café Müller’s' }, { text: 'word '.repeat(60).trim() }]).toString('latin1');
    expect(text).toContain("(Café Müller's) Tj");
    expect(text.match(/ Tj ET/g)!.length).toBeGreaterThan(3);
  });
});
