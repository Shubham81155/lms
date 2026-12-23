import crypto from 'crypto';
import { SUPPORT_USER_EMAIL } from './support-access';
import { z } from 'zod';
import { runWithTenant } from '@enterprise-lms/database';
import type { Prisma } from '@enterprise-lms/database';
import { config } from '../config';
import { basePrisma, prisma, runInTenantTransaction } from './prisma';
import { HttpError } from './http';
import { logAuditEvent } from './audit';
import { logger } from './logger';
import { invalidateTenantSessions, PAYMENT_LAPSED } from './session';
import { invalidate } from './cache';
import { startPeriodicJob, stopPeriodicJobs, withJobLock } from './job-lock';
import { computeGst, invoicePdf, nextInvoiceNumber, sellerParty, type Party } from './billing-invoice';
import { endRazorpaySubscription, razorpay, razorpayConfigured, subscriptionEnded, validWebhookSignature } from './razorpay';
import { mailAdmins } from './trial';
import type { Actor } from './organizations';

// Billing: plans the operator sells, an organisation's subscription (paid through Razorpay, or assigned by the
// operator), GST invoices for each charge, and the limits a plan sets. An organisation without a subscription has
// no plan limits (it is on a trial, or predates billing).
//
// Flow: the administrator saves billing details and subscribes (POST /billing/subscribe); Razorpay's hosted page
// takes the payment; its webhook (POST /billing/webhook, signed) activates the subscription, converts a trial
// organisation to paid, and issues an invoice per charge. A failing charge makes the subscription PAST_DUE; after
// BILLING_GRACE_DAYS the organisation goes read-only (the same read-only state an ended trial has, lib/trial.ts) and
// ORG_TRIAL_GRACE_DAYS later is suspended. A cancelled or finished subscription does the same at once.

export const BILLING_JOB = 'billing-overdue';
const DAY_MS = 86_400_000;
export const GST_STATE_CODE = /^(0[1-9]|[12]\d|3[0-8]|9[79])$/;
export const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export type SubscriptionStatus = 'NONE' | 'ACTIVE' | 'PAST_DUE' | 'CANCELLED';

// --------------------------------------------------------------------------- plans

export interface PlanRow {
  id: string;
  code: string;
  name: string;
  tier: string;
  seatLimit: number;
  courseLimit: number | null;
  storageGb: number | null;
  monthlyPaise: number;
  yearlyPaise: number;
  active?: boolean;
  sortOrder?: number;
}

export const planView = (p: PlanRow) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  tier: p.tier,
  seatLimit: p.seatLimit,
  courseLimit: p.courseLimit,
  storageGb: p.storageGb,
  monthlyPaise: p.monthlyPaise,
  yearlyPaise: p.yearlyPaise,
});

export const listActivePlans = () =>
  basePrisma.plan.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });

const planFields = {
  name: z.string().trim().min(1).max(80),
  tier: z.enum(['STARTER', 'PROFESSIONAL', 'ENTERPRISE']),
  seatLimit: z.number().int().min(1).max(10_000_000),
  courseLimit: z.number().int().min(1).max(10_000_000).nullable(),
  storageGb: z.number().int().min(1).max(10_000_000).nullable(),
  monthlyPaise: z.number().int().min(100).max(100_000_000),
  yearlyPaise: z.number().int().min(100).max(1_000_000_000),
  active: z.boolean(),
  sortOrder: z.number().int().min(0).max(1000),
};
export const createPlanSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9-]{1,31}$/),
    ...planFields,
    courseLimit: planFields.courseLimit.default(null),
    storageGb: planFields.storageGb.default(null),
    active: planFields.active.default(true),
    sortOrder: planFields.sortOrder.default(0),
  })
  .strict();
export const updatePlanSchema = z
  .object({ ...planFields })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

// --------------------------------------------------------------------------- audit

async function auditBilling(
  tenantId: string,
  action: string,
  diffJson: Record<string, unknown>,
  actor?: Actor,
  resourceId?: string
): Promise<void> {
  const entry = {
    action,
    resourceType: 'BILLING',
    resourceId: resourceId ?? tenantId,
    ipAddress: actor?.ipAddress,
    userAgent: actor?.userAgent,
    diffJson,
  };
  try {
    await runWithTenant(tenantId, () =>
      logAuditEvent({ ...entry, tenantId, userId: actor?.tenantId === tenantId ? actor.userId : undefined })
    );
    if (actor && actor.tenantId !== tenantId)
      await runWithTenant(actor.tenantId, () => logAuditEvent({ ...entry, tenantId: actor.tenantId, userId: actor.userId }));
  } catch (err) {
    logger.warn({ err, tenantId, action }, 'could not write a billing audit entry');
  }
}

// --------------------------------------------------------------------------- usage and limits

/** Bytes stored for an organisation: uploads, and what its SCORM packages unpacked to. */
async function storageUsed(client: Tx | typeof prisma, tenantId: string): Promise<number> {
  const [files, packages] = await Promise.all([
    client.storedFile.aggregate({ where: { tenantId }, _sum: { sizeBytes: true } }),
    client.scormPackage.aggregate({ where: { tenantId }, _sum: { sizeBytes: true } }),
  ]);
  return (files._sum.sizeBytes ?? 0) + (packages._sum.sizeBytes ?? 0);
}

export async function usageOf(tenantId: string) {
  return runWithTenant(tenantId, async () => {
    const [seats, courses, storageBytes] = await Promise.all([
      prisma.user.count({ where: { tenantId, status: { in: ['ACTIVE', 'INVITED'] }, email: { not: SUPPORT_USER_EMAIL } } }),
      prisma.course.count({ where: { tenantId, status: { not: 'ARCHIVED' } } }),
      storageUsed(prisma, tenantId),
    ]);
    return { seats, courses, storageBytes };
  });
}

/** The plan limits in force for an organisation: those of its subscription's plan, none without one. */
async function limitsOf(tenantId: string) {
  const sub = await runWithTenant(tenantId, () => prisma.subscription.findUnique({ where: { tenantId } }));
  if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'PAST_DUE')) return null;
  const plan = await basePrisma.plan.findUnique({ where: { id: sub.planId } });
  return plan
    ? { seatLimit: sub.seats, courseLimit: plan.courseLimit, storageBytes: plan.storageGb == null ? null : plan.storageGb * 1024 ** 3 }
    : null;
}

const courseFull = (limit: number) =>
  HttpError.coded(
    402,
    'COURSE_LIMIT_REACHED',
    `Your plan allows ${limit} courses and all are in use. Archive a course or upgrade the plan.`,
    { limit }
  );
const storageFull = () => new HttpError(402, "Your plan's storage is full. Delete files or upgrade the plan.");

/** 402 when creating one more course would pass the plan's course limit. A fast check; withCourseSlot is the strict one. */
export async function assertCourseAllowed(tenantId: string): Promise<void> {
  const limits = await limitsOf(tenantId);
  if (limits?.courseLimit == null) return;
  const { courses } = await usageOf(tenantId);
  if (courses >= limits.courseLimit) throw courseFull(limits.courseLimit);
}

/** 402 when storing `addBytes` more would pass the plan's storage limit. A fast check; withStorage is the strict one. */
export async function assertStorageAllowed(tenantId: string, addBytes: number): Promise<void> {
  const limits = await limitsOf(tenantId);
  if (limits?.storageBytes == null) return;
  const { storageBytes } = await usageOf(tenantId);
  if (storageBytes + addBytes > limits.storageBytes) throw storageFull();
}

/** Locks the tenant row (the same lock seats use) so the check and the insert that follow it cannot race another. */
const lockTenant = (tx: Tx, tenantId: string) => tx.$queryRaw`SELECT 1 FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;

/**
 * Locks the tenant and throws 402 if the course limit is reached; call it first inside the transaction that inserts the course.
 * The plan is read through `tx`: a second pooled connection taken while holding the transaction one can deadlock a small pool.
 */
export async function checkCourseSlot(tx: Tx, tenantId: string): Promise<void> {
  await lockTenant(tx, tenantId);
  const sub = await tx.subscription.findUnique({ where: { tenantId } });
  if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'PAST_DUE')) return;
  const plan = await tx.plan.findUnique({ where: { id: sub.planId } });
  if (plan?.courseLimit == null) return;
  const courses = await tx.course.count({ where: { tenantId, status: { not: 'ARCHIVED' } } });
  if (courses >= plan.courseLimit) throw courseFull(plan.courseLimit);
}

/** Checks the course limit and runs `fn` (which creates the course) in one transaction holding the tenant lock. */
export function withCourseSlot<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return runInTenantTransaction(tenantId, async (tx) => {
    await checkCourseSlot(tx, tenantId);
    return fn(tx);
  });
}

/** Locks the tenant and throws 402 when storing `addBytes` more would pass the plan's storage limit. Adding nothing is always allowed. */
export async function checkStorageRoom(tx: Tx, tenantId: string, addBytes: number): Promise<void> {
  await lockTenant(tx, tenantId);
  if (addBytes <= 0) return;
  const sub = await tx.subscription.findUnique({ where: { tenantId } });
  if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'PAST_DUE')) return;
  const plan = await tx.plan.findUnique({ where: { id: sub.planId } });
  if (plan?.storageGb == null) return;
  if ((await storageUsed(tx, tenantId)) + addBytes > plan.storageGb * 1024 ** 3) throw storageFull();
}

/** Checks the storage limit for `addBytes` more and runs `fn` (which records the file) under the tenant lock. */
export function withStorage<T>(tenantId: string, addBytes: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return runInTenantTransaction(tenantId, async (tx) => {
    await checkStorageRoom(tx, tenantId, addBytes);
    return fn(tx);
  });
}

// --------------------------------------------------------------------------- the organisation's view

const iso = (d: Date | null | undefined) => d ?? null;

export async function billingOverview(tenantId: string) {
  const [sub, profile, usage, tenantRow] = await Promise.all([
    runWithTenant(tenantId, () => prisma.subscription.findUnique({ where: { tenantId } })),
    runWithTenant(tenantId, () => prisma.billingProfile.findUnique({ where: { tenantId } })),
    usageOf(tenantId),
    runWithTenant(tenantId, () => prisma.tenant.findUnique({ where: { id: tenantId }, select: { seatQuota: true } })),
  ]);
  const plan = sub ? await basePrisma.plan.findUnique({ where: { id: sub.planId } }) : null;
  const live = !!sub && sub.status !== 'PENDING';
  const status: SubscriptionStatus = live ? (sub!.status as SubscriptionStatus) : 'NONE';
  const inForce = live && (status === 'ACTIVE' || status === 'PAST_DUE');
  return {
    plan: live && plan ? planView(plan) : null,
    status,
    interval: live ? (sub!.interval as 'MONTH' | 'YEAR') : null,
    seats: live ? sub!.seats : null,
    currentPeriodEnd: live ? iso(sub!.currentPeriodEnd) : null,
    cancelAtPeriodEnd: live ? sub!.cancelAtPeriodEnd : false,
    /** The operator set the plan up by hand: it is not paid through Razorpay and cannot be cancelled here. */
    assignedByOperator: inForce && !sub!.razorpaySubscriptionId,
    /** Checkout started but the payment not yet confirmed by Razorpay's webhook. */
    pending: !!sub && sub.status === 'PENDING',
    pendingSince: sub && sub.status === 'PENDING' ? sub.updatedAt : null,
    usage: {
      seats: usage.seats,
      // Without a subscription in force the organisation's own seat quota (a trial's) is the limit, if it has one.
      seatLimit: inForce ? sub!.seats : (tenantRow?.seatQuota ?? null),
      courses: usage.courses,
      courseLimit: inForce ? (plan?.courseLimit ?? null) : null,
      storageBytes: usage.storageBytes,
      storageLimitBytes: inForce && plan?.storageGb != null ? plan.storageGb * 1024 ** 3 : null,
    },
    profile: profile
      ? { legalName: profile.legalName, gstin: profile.gstin, address: profile.address, stateCode: profile.stateCode }
      : null,
    razorpayKeyId: razorpayConfigured() ? (config.RAZORPAY_KEY_ID ?? null) : null,
    configured: razorpayConfigured(),
  };
}

export const profileSchema = z
  .object({
    legalName: z.string().trim().min(2).max(200),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .optional()
      .nullable()
      .transform((v) => v || null)
      .refine((v) => v === null || GSTIN.test(v), 'That is not a valid GSTIN'),
    address: z.string().trim().min(5).max(500),
    stateCode: z.string().trim().regex(GST_STATE_CODE, 'Use the two-digit GST state code, e.g. 27'),
  })
  .strict()
  .refine((v) => !v.gstin || v.gstin.slice(0, 2) === v.stateCode, {
    message: 'The first two digits of the GSTIN are the state code',
    path: ['gstin'],
  });

export async function saveProfile(tenantId: string, input: z.infer<typeof profileSchema>, actor: Actor) {
  const data = { legalName: input.legalName, gstin: input.gstin, address: input.address, stateCode: input.stateCode };
  await runWithTenant(tenantId, () => prisma.billingProfile.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data }));
  await auditBilling(
    tenantId,
    'BILLING_PROFILE_UPDATED',
    { legalName: data.legalName, gstin: data.gstin, stateCode: data.stateCode },
    actor
  );
}

// --------------------------------------------------------------------------- subscribing

export const subscribeSchema = z
  .object({ planId: z.string().min(1).max(64), interval: z.enum(['MONTH', 'YEAR']), seats: z.number().int().min(1).max(10_000_000) })
  .strict();

async function razorpayPlanFor(
  plan: Awaited<ReturnType<typeof basePrisma.plan.findUniqueOrThrow>>,
  interval: 'MONTH' | 'YEAR'
): Promise<string> {
  const have = interval === 'MONTH' ? plan.razorpayMonthlyPlanId : plan.razorpayYearlyPlanId;
  if (have) return have;
  const amountPaise = interval === 'MONTH' ? plan.monthlyPaise : plan.yearlyPaise;
  const created = await razorpay().createPlan({
    name: `${plan.name} (${interval === 'MONTH' ? 'monthly' : 'yearly'}, per seat)`,
    interval,
    amountPaise,
  });
  // Kept only while the price is still the one just registered and nobody registered it first.
  const kept =
    interval === 'MONTH'
      ? await basePrisma.plan.updateMany({
          where: { id: plan.id, monthlyPaise: amountPaise, razorpayMonthlyPlanId: null },
          data: { razorpayMonthlyPlanId: created.id },
        })
      : await basePrisma.plan.updateMany({
          where: { id: plan.id, yearlyPaise: amountPaise, razorpayYearlyPlanId: null },
          data: { razorpayYearlyPlanId: created.id },
        });
  if (kept.count === 1) return created.id;
  const fresh = await basePrisma.plan.findUniqueOrThrow({ where: { id: plan.id } });
  const [price, id] =
    interval === 'MONTH' ? [fresh.monthlyPaise, fresh.razorpayMonthlyPlanId] : [fresh.yearlyPaise, fresh.razorpayYearlyPlanId];
  if (price !== amountPaise)
    throw HttpError.coded(
      409,
      'PLAN_PRICE_CHANGED',
      'The price of this plan has just changed. Reload the page and check it before you subscribe'
    );
  return id ?? created.id;
}

/** How long an unfinished subscribe() claim blocks another one (a crashed request must not block for ever). */
const CLAIM_TTL_MS = 60_000;

/**
 * Makes sure an earlier checkout can no longer be paid before a new one replaces it. Refuses when its payment is in
 * (or on its way in): replacing it then would take the customer's money twice.
 */
async function closeEarlierCheckout(razorpaySubscriptionId: string, tenantId: string): Promise<void> {
  let state;
  try {
    state = await razorpay().fetchSubscription(razorpaySubscriptionId);
  } catch (err) {
    logger.warn({ err, tenantId }, 'could not read the state of the earlier checkout');
    throw HttpError.coded(
      409,
      'PAYMENT_STATE_UNKNOWN',
      'We could not check whether your earlier payment went through. Nothing was changed; try again in a few minutes'
    );
  }
  if (subscriptionEnded(state)) return;
  if (state!.status !== 'created' || state!.paidCount > 0)
    throw HttpError.coded(
      409,
      'PAYMENT_IN_PROGRESS',
      'Your earlier payment is still being confirmed. Do not pay again: reload this page in a few minutes, and contact us if nothing has changed'
    );
  try {
    await endRazorpaySubscription(razorpaySubscriptionId);
  } catch (err) {
    logger.warn({ err, tenantId }, 'could not close the earlier unpaid checkout');
    throw HttpError.coded(
      409,
      'PAYMENT_STATE_UNKNOWN',
      'We could not check whether your earlier payment went through. Nothing was changed; try again in a few minutes'
    );
  }
}

export async function subscribe(tenantId: string, input: z.infer<typeof subscribeSchema>, actor: Actor) {
  if (!razorpayConfigured()) throw new HttpError(503, 'Online payment is not set up on this platform yet');
  const plan = await basePrisma.plan.findUnique({ where: { id: input.planId } });
  if (!plan || !plan.active) throw new HttpError(404, 'That plan is not available');
  if (input.seats > plan.seatLimit) throw new HttpError(400, `The ${plan.name} plan has at most ${plan.seatLimit} seats`);
  const { seats: used } = await usageOf(tenantId);
  if (input.seats < used) throw new HttpError(409, `${used} seats are in use, so at least ${used} are needed`);

  // Everything that can fail without touching an earlier checkout comes first; then the earlier checkout is closed.
  const [profile, earlier] = await runWithTenant(tenantId, () =>
    Promise.all([prisma.billingProfile.findUnique({ where: { tenantId } }), prisma.subscription.findUnique({ where: { tenantId } })])
  );
  if (!profile) throw new HttpError(409, 'Add your billing details first: they go on the invoice');
  const razorpayPlanId = await razorpayPlanFor(plan, input.interval);
  const closedId = earlier?.status === 'PENDING' ? earlier.razorpaySubscriptionId : null;
  if (closedId) await closeEarlierCheckout(closedId, tenantId);

  // Then claim: under a per-organisation lock, check the state and mark the row PENDING with no Razorpay id yet.
  // A second request meanwhile sees the claim and is refused, so only one creates a Razorpay subscription. The lock
  // is held for these statements only, never across the Razorpay calls.
  const claimData = {
    planId: plan.id,
    interval: input.interval,
    seats: input.seats,
    status: 'PENDING',
    razorpaySubscriptionId: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    pastDueSince: null,
    lastEventAt: null,
  };
  await runInTenantTransaction(tenantId, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'billing-subscribe:' + tenantId}))`;
    const existing = await tx.subscription.findUnique({ where: { tenantId } });
    if (existing && (existing.status === 'ACTIVE' || existing.status === 'PAST_DUE'))
      throw new HttpError(409, 'This organisation is already subscribed. Cancel the subscription before choosing another plan');
    if (
      existing &&
      existing.status === 'PENDING' &&
      (existing.razorpaySubscriptionId
        ? existing.razorpaySubscriptionId !== closedId // another request got there first
        : Date.now() - existing.updatedAt.getTime() < CLAIM_TTL_MS)
    )
      throw new HttpError(409, 'A subscription is already being set up for this organisation. Try again in a minute');
    await tx.subscription.upsert({ where: { tenantId }, create: { tenantId, ...claimData }, update: claimData });
  });

  let created: Awaited<ReturnType<ReturnType<typeof razorpay>['createSubscription']>>;
  try {
    created = await razorpay().createSubscription({
      planId: razorpayPlanId,
      quantity: input.seats,
      totalCount: input.interval === 'MONTH' ? 120 : 10,
      notes: { tenantId },
    });
  } catch (err) {
    // Release the claim so the customer can retry at once.
    await runWithTenant(tenantId, () =>
      prisma.subscription.deleteMany({ where: { tenantId, status: 'PENDING', razorpaySubscriptionId: null } })
    ).catch(() => undefined);
    throw err;
  }
  const stored = await runWithTenant(tenantId, () =>
    prisma.subscription.updateMany({
      where: { tenantId, status: 'PENDING', razorpaySubscriptionId: null },
      data: { razorpaySubscriptionId: created.id },
    })
  );
  if (stored.count === 0) {
    await razorpay()
      .cancelSubscription(created.id, false)
      .catch((err) => logger.warn({ err, tenantId }, 'could not close a subscription that lost its claim'));
    throw new HttpError(409, 'A subscription is already being set up for this organisation. Try again in a minute');
  }
  await auditBilling(
    tenantId,
    'SUBSCRIPTION_STARTED',
    { plan: plan.code, interval: input.interval, seats: input.seats, razorpaySubscriptionId: created.id },
    actor
  );
  return { subscriptionId: created.id, razorpayKeyId: config.RAZORPAY_KEY_ID ?? null, shortUrl: created.shortUrl };
}

async function currentPaidSubscription(tenantId: string) {
  const sub = await runWithTenant(tenantId, () => prisma.subscription.findUnique({ where: { tenantId } }));
  if (!sub || (sub.status !== 'ACTIVE' && sub.status !== 'PAST_DUE')) throw new HttpError(409, 'This organisation has no subscription');
  if (!sub.razorpaySubscriptionId) throw new HttpError(409, 'This plan was set up by the platform operator: contact us to change it');
  return sub;
}

/** Stops renewals at the end of the paid period. */
export async function cancelSubscription(tenantId: string, actor: Actor) {
  const sub = await currentPaidSubscription(tenantId);
  if (sub.cancelAtPeriodEnd) throw new HttpError(409, 'The subscription is already set to end');
  await razorpay().cancelSubscription(sub.razorpaySubscriptionId!, true);
  await runWithTenant(tenantId, () => prisma.subscription.update({ where: { tenantId }, data: { cancelAtPeriodEnd: true } }));
  await auditBilling(tenantId, 'SUBSCRIPTION_CANCEL_SCHEDULED', { currentPeriodEnd: iso(sub.currentPeriodEnd) }, actor);
}

/** Takes back a cancellation scheduled for the end of the period. */
export async function resumeSubscription(tenantId: string, actor: Actor) {
  const sub = await currentPaidSubscription(tenantId);
  if (!sub.cancelAtPeriodEnd) throw new HttpError(409, 'The subscription is not set to end');
  await razorpay().cancelScheduledChanges(sub.razorpaySubscriptionId!);
  await runWithTenant(tenantId, () => prisma.subscription.update({ where: { tenantId }, data: { cancelAtPeriodEnd: false } }));
  await auditBilling(tenantId, 'SUBSCRIPTION_RESUMED', {}, actor);
}

// --------------------------------------------------------------------------- applying a plan to the organisation

type Tx = Prisma.TransactionClient;

/**
 * Gives the organisation what the plan includes (tier, seats) and makes it a paying one: a trial organisation, or
 * one suspended because its trial or payment lapsed, becomes ACTIVE. An organisation the operator suspended stays so.
 */
async function applyPlan(tx: Tx, tenantId: string, plan: { tier: string }, seats: number): Promise<boolean> {
  const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true, trialExpiredAt: true } });
  if (!t) return false;
  const reopen = t.status === 'TRIAL' || (t.status === 'SUSPENDED' && !!t.trialExpiredAt);
  await tx.tenant.update({
    where: { id: tenantId },
    data: {
      tier: plan.tier as Prisma.TenantUpdateInput['tier'],
      seatQuota: seats,
      ...(reopen ? { status: 'ACTIVE', trialEndsAt: null, trialExpiredAt: null, trialRemindersSent: 0 } : {}),
    },
  });
  return reopen;
}

/** An active organisation goes read-only (then, after ORG_TRIAL_GRACE_DAYS, suspended), as when a trial ends. */
async function lapseTenant(tx: Tx, tenantId: string, now: Date): Promise<boolean> {
  const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { status: true, slug: true } });
  if (!t || t.status !== 'ACTIVE' || (config.PLATFORM_OPERATOR_TENANT && t.slug === config.PLATFORM_OPERATOR_TENANT)) return false;
  await tx.tenant.update({
    where: { id: tenantId },
    data: { status: 'TRIAL', trialEndsAt: now, trialExpiredAt: now, trialRemindersSent: 3 | PAYMENT_LAPSED },
  });
  return true;
}

// --------------------------------------------------------------------------- invoices

export async function issueInvoice(
  tx: Tx,
  tenantId: string,
  input: { totalPaise: number; description: string; paymentId: string | null; now: Date }
) {
  const profile = await tx.billingProfile.findUnique({ where: { tenantId } });
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { name: true } });
  const seller = sellerParty();
  const buyer: Party = profile
    ? { legalName: profile.legalName, gstin: profile.gstin, address: profile.address, stateCode: profile.stateCode }
    : { legalName: tenant?.name ?? 'Customer', gstin: null, address: '', stateCode: seller.stateCode };
  const split = computeGst(input.totalPaise, buyer.stateCode, seller.stateCode);
  const { number, financialYear } = await nextInvoiceNumber(tx, input.now);
  return tx.invoice.create({
    data: {
      tenantId,
      number,
      financialYear,
      issuedAt: input.now,
      razorpayPaymentId: input.paymentId,
      description: input.description,
      ...split,
      buyerJson: buyer as unknown as Prisma.InputJsonValue,
      sellerJson: seller as unknown as Prisma.InputJsonValue,
    },
  });
}

export async function listInvoices(tenantId: string) {
  const rows = await runWithTenant(tenantId, () =>
    prisma.invoice.findMany({ where: { tenantId }, orderBy: { issuedAt: 'desc' }, take: 200 })
  );
  return rows.map((i) => ({
    id: i.id,
    number: i.number,
    issuedAt: i.issuedAt,
    amountPaise: i.totalPaise,
    taxPaise: i.cgstPaise + i.sgstPaise + i.igstPaise,
    status: i.status,
  }));
}

export async function invoicePdfFor(tenantId: string, id: string): Promise<{ number: string; pdf: Buffer }> {
  const i = await runWithTenant(tenantId, () => prisma.invoice.findFirst({ where: { id, tenantId } }));
  if (!i) throw new HttpError(404, 'Invoice not found');
  const pdf = invoicePdf({
    number: i.number,
    issuedAt: i.issuedAt,
    description: i.description,
    taxablePaise: i.taxablePaise,
    cgstPaise: i.cgstPaise,
    sgstPaise: i.sgstPaise,
    igstPaise: i.igstPaise,
    totalPaise: i.totalPaise,
    gstRatePercent: i.gstRatePercent,
    buyer: i.buyerJson as unknown as Party,
    seller: i.sellerJson as unknown as Party,
  });
  return { number: i.number, pdf };
}

// --------------------------------------------------------------------------- the webhook

export type WebhookResult = { status: 'handled' | 'duplicate' | 'ignored' };

interface RzpSubscription {
  id: string;
  quantity?: number;
  current_end?: number | null;
  notes?: Record<string, string> | unknown[];
}
interface RzpPayment {
  id: string;
  amount: number;
  currency?: string;
}
const HANDLED_EVENTS = new Set([
  'subscription.activated',
  'subscription.charged',
  'subscription.resumed',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
]);
/** An INR payment of a positive whole number of paise: the only kind an invoice is issued for. */
const validPayment = (p: RzpPayment | undefined): p is RzpPayment =>
  !!p &&
  typeof p.id === 'string' &&
  p.id.length > 0 &&
  Number.isSafeInteger(p.amount) &&
  p.amount > 0 &&
  (!p.currency || p.currency === 'INR');

/**
 * Handles one Razorpay webhook delivery. `rawBody` is exactly what was received (the signature covers it);
 * `eventId` is the X-Razorpay-Event-Id header. Throws HttpError 400 for a bad signature or body, 503 when the
 * webhook secret is not set. An event already handled is acknowledged without changing anything.
 */
export async function handleWebhook(
  rawBody: string,
  signature: string | undefined,
  eventId: string | undefined,
  now = new Date()
): Promise<WebhookResult> {
  const secret = config.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, 'Webhooks are not set up');
  if (!validWebhookSignature(secret, rawBody, signature)) throw new HttpError(400, 'Invalid signature');
  let body: {
    event?: unknown;
    created_at?: unknown;
    payload?: { subscription?: { entity?: RzpSubscription }; payment?: { entity?: RzpPayment } };
  } | null;
  try {
    body = JSON.parse(rawBody);
  } catch {
    throw new HttpError(400, 'Invalid body');
  }
  const type = typeof body?.event === 'string' ? body.event : '';
  const sub: RzpSubscription | undefined = body?.payload?.subscription?.entity;
  const payment: RzpPayment | undefined = body?.payload?.payment?.entity;
  // The idempotency key is the signed body itself: X-Razorpay-Event-Id is not covered by the signature, so keying on
  // it would let anyone who captured one signed delivery replay it under a fresh id. Razorpay's retries resend the
  // same bytes, so they still collapse into one.
  void eventId;
  const id = crypto.createHash('sha256').update(rawBody).digest('hex');
  const tenantId = sub && !Array.isArray(sub.notes) ? sub.notes?.tenantId : undefined;
  if (!HANDLED_EVENTS.has(type) || !sub?.id || typeof tenantId !== 'string' || !tenantId || tenantId.length > 128)
    return { status: 'ignored' };

  // Razorpay retries failed deliveries, so an event can arrive after a newer one.
  const createdAt = body?.created_at;
  const eventAt = typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt > 0 ? new Date(createdAt * 1000) : null;

  const result = await runInTenantTransaction(tenantId, async (tx) => {
    // ON CONFLICT DO NOTHING waits for a concurrent delivery of the same event, so exactly one of them proceeds.
    const { count } = await tx.billingEvent.createMany({ data: [{ id, type }], skipDuplicates: true });
    if (!count) return { status: 'duplicate' as const };
    const row = await tx.subscription.findUnique({ where: { tenantId } });
    // Only the subscription this organisation has started: an event for an older, replaced one changes nothing.
    // It is not remembered as seen, so a delivery that raced ahead of our own records can be evaluated again.
    if (!row || row.razorpaySubscriptionId !== sub.id) {
      await tx.billingEvent.delete({ where: { id } });
      return { status: 'ignored' as const, unmatched: true };
    }
    const plan = await tx.plan.findUnique({ where: { id: row.planId } });
    const periodEnd = sub.current_end ? new Date(sub.current_end * 1000) : row.currentPeriodEnd;
    const seats = sub.quantity && sub.quantity > 0 ? sub.quantity : row.seats;
    const changes: Record<string, unknown> = { event: type };
    let sessions = false;

    // A cancelled subscription stays so: a late activation or failure event must not revive it. A charge that did go
    // through still gets its invoice.
    const dead = row.status === 'CANCELLED';
    if (dead && type !== 'subscription.charged') return { status: 'ignored' as const };
    // The same for an event older than the newest one applied: a late "payment failing" must not undo the successful
    // charge that followed it. Only the end of a subscription is final whenever the news of it arrives.
    const ends = type === 'subscription.cancelled' || type === 'subscription.completed';
    const stale = !ends && !!eventAt && !!row.lastEventAt && eventAt < row.lastEventAt;
    if (stale && type !== 'subscription.charged') return { status: 'ignored' as const };
    const seen = eventAt && !(row.lastEventAt && row.lastEventAt > eventAt) ? { lastEventAt: eventAt } : {};

    switch (type) {
      case 'subscription.activated':
      case 'subscription.charged':
      case 'subscription.resumed': {
        if (!dead && !stale) {
          await tx.subscription.update({
            where: { tenantId },
            data: { status: 'ACTIVE', seats, currentPeriodEnd: periodEnd, pastDueSince: null, ...seen },
          });
          if (plan) sessions = (await applyPlan(tx, tenantId, plan, seats)) || sessions;
        }
        if (type === 'subscription.charged' && plan && validPayment(payment)) {
          const already = await tx.invoice.findUnique({ where: { razorpayPaymentId: payment.id } });
          if (!already) {
            const inv = await issueInvoice(tx, tenantId, {
              totalPaise: payment.amount,
              description: `${plan.name} plan: ${seats} seat${seats === 1 ? '' : 's'}, ${row.interval === 'MONTH' ? 'monthly' : 'yearly'} subscription`,
              paymentId: payment.id,
              now,
            });
            changes.invoice = inv.number;
          }
        }
        break;
      }
      case 'subscription.pending':
      case 'subscription.halted':
        await tx.subscription.update({
          where: { tenantId },
          data: { status: 'PAST_DUE', pastDueSince: row.pastDueSince ?? now, ...seen },
        });
        break;
      case 'subscription.cancelled':
      case 'subscription.completed':
        // A checkout that was never paid gave the organisation nothing, so closing it takes nothing away.
        if (row.status === 'PENDING') {
          await tx.subscription.delete({ where: { tenantId } });
          break;
        }
        await tx.subscription.update({
          where: { tenantId },
          data: { status: 'CANCELLED', cancelAtPeriodEnd: false, pastDueSince: null, ...seen },
        });
        sessions = await lapseTenant(tx, tenantId, now);
        changes.lapsed = sessions;
        break;
    }
    return { status: 'handled' as const, sessions, changes };
  });

  if (result.status === 'handled') {
    await invalidate(tenantId, 'tenant-config'); // the plan (tier) may have changed
    if (result.sessions) invalidateTenantSessions(tenantId);
    await auditBilling(tenantId, 'BILLING_EVENT', { ...result.changes, razorpaySubscriptionId: sub.id });
  }
  if ('unmatched' in result && type === 'subscription.charged' && validPayment(payment))
    await recordUnmatchedCharge(tenantId, sub.id, payment);
  return { status: result.status };
}

/**
 * Money arrived for a subscription no organisation here has. Nobody gets a plan or an invoice for it, so somebody
 * has to look: it is logged as an error and entered in the operator's audit trail, and in the organisation's own.
 */
async function recordUnmatchedCharge(tenantId: string, razorpaySubscriptionId: string, payment: RzpPayment): Promise<void> {
  const details = { razorpaySubscriptionId, razorpayPaymentId: payment.id, amountPaise: payment.amount };
  logger.error(
    { tenantId, ...details },
    'a charge arrived for a subscription we do not know: check it at Razorpay and refund it if needed'
  );
  try {
    const known = await basePrisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } });
    const operator = config.PLATFORM_OPERATOR_TENANT
      ? await basePrisma.tenant.findUnique({ where: { slug: config.PLATFORM_OPERATOR_TENANT }, select: { id: true } })
      : null;
    for (const trail of new Set([known?.id, operator?.id]))
      if (trail)
        await runWithTenant(trail, () =>
          logAuditEvent({
            tenantId: trail,
            action: 'BILLING_CHARGE_UNMATCHED',
            resourceType: 'BILLING',
            resourceId: tenantId,
            diffJson: details,
          })
        );
  } catch (err) {
    logger.warn({ err, tenantId }, 'could not write a billing audit entry');
  }
}

// --------------------------------------------------------------------------- operator

/**
 * Ends an organisation's Razorpay subscription now, for the operator (the organisation may be suspended, so its own
 * administrators cannot). As when Razorpay reports a cancellation, the organisation becomes read-only; assigning a
 * plan or making it active opens it again. A checkout that was never paid is just closed.
 */
export async function operatorCancelSubscription(tenantId: string, actor: Actor, now = new Date()): Promise<void> {
  const tenant = await basePrisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, slug: true } });
  if (!tenant) throw new HttpError(404, 'Organisation not found');
  const sub = await runWithTenant(tenantId, () => prisma.subscription.findUnique({ where: { tenantId } }));
  if (!sub || sub.status === 'CANCELLED') throw HttpError.coded(409, 'NO_SUBSCRIPTION', 'This organisation has no subscription to cancel');
  const razorpaySubscriptionId = sub.razorpaySubscriptionId;
  if (!razorpaySubscriptionId)
    throw HttpError.coded(
      409,
      'SUBSCRIPTION_NOT_PAID_ONLINE',
      'This plan was assigned by hand, not paid through Razorpay: remove the plan instead'
    );
  try {
    await endRazorpaySubscription(razorpaySubscriptionId);
  } catch (err) {
    logger.warn({ err, tenantId }, 'could not cancel the subscription for the operator');
    throw HttpError.coded(502, 'PAYMENT_PROVIDER_FAILED', 'Razorpay could not cancel the subscription. Nothing was changed; try again');
  }
  // Razorpay's own webhook may get here first; both leave the same state.
  const lapsed = await runInTenantTransaction(tenantId, async (tx) => {
    const row = await tx.subscription.findUnique({ where: { tenantId } });
    if (row?.razorpaySubscriptionId !== razorpaySubscriptionId || row.status === 'CANCELLED') return false;
    if (row.status === 'PENDING') {
      await tx.subscription.delete({ where: { tenantId } });
      return false;
    }
    await tx.subscription.update({ where: { tenantId }, data: { status: 'CANCELLED', cancelAtPeriodEnd: false, pastDueSince: null } });
    return lapseTenant(tx, tenantId, now);
  });
  if (lapsed) invalidateTenantSessions(tenantId);
  await auditBilling(
    tenantId,
    'SUBSCRIPTION_CANCELLED_BY_OPERATOR',
    { tenant: tenant.slug, before: sub.status, razorpaySubscriptionId, lapsed },
    actor
  );
}

export async function assignPlan(tenantId: string, input: { planId: string | null; seats?: number }, actor: Actor) {
  const tenant = await basePrisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, slug: true } });
  if (!tenant) throw new HttpError(404, 'Organisation not found');
  if (tenantId === actor.tenantId) throw new HttpError(409, 'The platform operator organisation has no plan');
  const existing = await runWithTenant(tenantId, () => prisma.subscription.findUnique({ where: { tenantId } }));
  if (existing?.razorpaySubscriptionId && (existing.status === 'ACTIVE' || existing.status === 'PAST_DUE'))
    throw new HttpError(409, 'This organisation pays through Razorpay: the subscription has to be cancelled first');

  // A checkout link that was never paid stays payable at Razorpay. Close it before our record of it goes, or the
  // customer could be charged for a subscription we no longer know.
  const closeUnpaid = async () => {
    if (!existing?.razorpaySubscriptionId || existing.status !== 'PENDING') return;
    try {
      await endRazorpaySubscription(existing.razorpaySubscriptionId);
    } catch (err) {
      logger.warn({ err, tenantId }, 'could not close the unpaid subscription before assigning a plan');
      throw new HttpError(502, 'The open Razorpay checkout of this organisation could not be closed. Nothing was changed; try again');
    }
  };

  if (input.planId === null) {
    await closeUnpaid();
    if (existing) await runWithTenant(tenantId, () => prisma.subscription.delete({ where: { tenantId } }));
    await auditBilling(
      tenantId,
      'PLAN_UNASSIGNED',
      { tenant: tenant.slug, before: existing ? { planId: existing.planId, seats: existing.seats } : null },
      actor
    );
    return;
  }
  const plan = await basePrisma.plan.findUnique({ where: { id: input.planId } });
  if (!plan) throw new HttpError(404, 'Plan not found');
  const seats = input.seats ?? plan.seatLimit;
  if (seats > plan.seatLimit) throw new HttpError(400, `The ${plan.name} plan has at most ${plan.seatLimit} seats`);
  const { seats: used } = await usageOf(tenantId);
  if (seats < used) throw new HttpError(409, `${used} seats are in use, so at least ${used} are needed`);
  const data = {
    planId: plan.id,
    interval: 'MONTH',
    seats,
    status: 'ACTIVE',
    razorpaySubscriptionId: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    pastDueSince: null,
    lastEventAt: null,
  };
  await closeUnpaid();
  const reopened = await runInTenantTransaction(tenantId, async (tx) => {
    await tx.subscription.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
    return applyPlan(tx, tenantId, plan, seats);
  });
  await invalidate(tenantId, 'tenant-config'); // the plan (tier) changed
  if (reopened) invalidateTenantSessions(tenantId);
  await auditBilling(tenantId, 'PLAN_ASSIGNED', { tenant: tenant.slug, plan: plan.code, seats, reopened }, actor);
}

// --------------------------------------------------------------------------- the background job

/**
 * Subscriptions whose charge has been failing for longer than BILLING_GRACE_DAYS make their organisation
 * read-only. `now` is for tests. Returns the organisations lapsed.
 */
export async function runBillingJob(now = new Date()): Promise<number> {
  const notOperator = config.PLATFORM_OPERATOR_TENANT ? { NOT: { slug: config.PLATFORM_OPERATOR_TENANT } } : {};
  const tenants = await basePrisma.tenant.findMany({
    where: { status: 'ACTIVE', ...notOperator },
    select: { id: true, slug: true, name: true, customDomain: true },
  });
  const cutoff = new Date(now.getTime() - config.BILLING_GRACE_DAYS * DAY_MS);
  let lapsed = 0;
  for (const t of tenants) {
    try {
      const overdue = await runWithTenant(t.id, () =>
        prisma.subscription.findFirst({ where: { tenantId: t.id, status: 'PAST_DUE', pastDueSince: { not: null, lte: cutoff } } })
      );
      if (!overdue) continue;
      const did = await runInTenantTransaction(t.id, (tx) => lapseTenant(tx, t.id, now));
      if (!did) continue;
      invalidateTenantSessions(t.id);
      lapsed++;
      await auditBilling(t.id, 'BILLING_LAPSED', {
        tenant: t.slug,
        pastDueSince: overdue.pastDueSince,
        graceDays: config.BILLING_GRACE_DAYS,
      });
      const until = new Date(now.getTime() + config.ORG_TRIAL_GRACE_DAYS * DAY_MS);
      await mailAdmins(
        t,
        `${t.name} is read-only: a payment is overdue`,
        `The payment for the subscription of ${t.name} has been failing for more than ${config.BILLING_GRACE_DAYS} days. Everyone can still sign in and see their courses, records and certificates, and take their data out, but nothing can be changed.\n\nPay under Billing in the admin area to open it again. Without a payment the organisation will be suspended on ${until.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' })}.`
      );
    } catch (err) {
      logger.error({ err, tenantId: t.id }, 'billing job failed for an organisation');
    }
  }
  if (lapsed) logger.info({ lapsed }, 'billing job');
  return lapsed;
}

export const runBillingJobLocked = (now?: Date) => withJobLock(BILLING_JOB, () => runBillingJob(now));
export const stopBillingJob = () => stopPeriodicJobs();
export const startBillingJob = (): (() => void) => {
  startPeriodicJob(BILLING_JOB, config.BILLING_JOB_INTERVAL_SECONDS, () => runBillingJob());
  return stopBillingJob;
};
