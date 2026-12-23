import { runWithTenant, type Notification } from '@enterprise-lms/database';
import { config } from '../config';
import { basePrisma, prisma } from './prisma';
import { logger } from './logger';
import { sendMail } from './mailer';
import { hourInZone, inQuietHours } from './notify';
import { tenantUrl } from './tenant-url';

// Sends the e-mails queued by notify() (emailStatus = PENDING). Safe to run on several instances at
// once: each notification is claimed (emailClaimedAt) with a conditional update before it is sent, and nobody else
// takes it while the claim is fresh. A failed attempt releases the claim; one left by a process that died goes
// stale after CLAIM_STALE_MS and is tried again (the only case in which a mail could go out twice).

export const MAX_ATTEMPTS = 5;
/** A queued e-mail that has waited this long (stuck behind quiet hours or failures) is dropped as stale. */
export const EXPIRE_AFTER_MS = 48 * 3_600_000;
const DEFAULT_BATCH = 100;
/** After this a claim counts as abandoned. Far longer than a send can take. */
export const CLAIM_STALE_MS = 15 * 60_000;
/** Rows read per query while looking for mail that can go out now. */
const PAGE = 200;

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * Only same-app paths and https links become clickable; anything else is omitted. Paths are made absolute on
 * `base`, the recipient's organisation address (APP_URL when not given).
 */
export function absoluteLink(link: string | null, base: string = config.APP_URL): string | null {
  if (!link) return null;
  if (link.startsWith('/') && !link.startsWith('//')) return `${base.replace(/\/+$/, '')}${link}`;
  return /^https:\/\//i.test(link) ? link : null;
}

export function renderEmail(n: { title: string; body: string | null; link: string | null }, tenantName: string, base?: string) {
  const url = absoluteLink(n.link, base);
  const footer = `You are receiving this because of your notification settings at ${tenantName}. You can change them in the app.`;
  const text = [n.title, n.body ?? '', url ? `Open: ${url}` : '', '', footer].filter((l, i) => l !== '' || i > 2).join('\n');
  const html =
    `<div style="font-family:system-ui,sans-serif;max-width:560px">` +
    `<h2 style="margin:0 0 12px">${escapeHtml(n.title)}</h2>` +
    (n.body ? `<p style="white-space:pre-wrap">${escapeHtml(n.body)}</p>` : '') +
    (url ? `<p><a href="${escapeHtml(url)}">Open in ${escapeHtml(tenantName)}</a></p>` : '') +
    `<hr style="border:none;border-top:1px solid #ddd"><p style="color:#666;font-size:12px">${escapeHtml(footer)}</p></div>`;
  return { subject: n.title.replace(/[\r\n]+/g, ' ').slice(0, 200), text, html };
}

export interface DispatchResult {
  sent: number;
  failed: number;
  /** Waiting for the recipient's quiet hours to end. */
  held: number;
  /** Cancelled: recipient inactive, e-mail turned off since queuing, or too old. */
  dropped: number;
}

async function processTenant(
  tenant: { id: string; name: string; slug: string; customDomain: string | null },
  now: Date,
  batch: number,
  totals: DispatchResult
) {
  const started = Date.now();
  /** `now` moved on by the time this round has taken, so a claim made late in a long round is not born stale. */
  const clock = () => new Date(now.getTime() + (Date.now() - started));
  const unclaimed = () => ({ OR: [{ emailClaimedAt: null }, { emailClaimedAt: { lt: new Date(clock().getTime() - CLAIM_STALE_MS) } }] });

  const loadRecipient = async (userId: string) => {
    const [user, prefs] = await Promise.all([
      prisma.user.findFirst({ where: { id: userId }, select: { email: true, status: true } }),
      prisma.notificationPreference.findUnique({ where: { userId } }),
    ]);
    return { user, prefs };
  };
  const recipients = new Map<string, Awaited<ReturnType<typeof loadRecipient>>>();

  // Oldest first, page by page. Mail held for quiet hours is passed over and does not use up the batch, so it
  // cannot keep other people's mail waiting.
  let after: { createdAt: Date; id: string } | null = null;
  let left = batch;
  while (left > 0) {
    const page: Notification[] = await prisma.notification.findMany({
      where: {
        emailStatus: 'PENDING',
        AND: [
          unclaimed(),
          ...(after ? [{ OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] }] : []),
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE,
    });
    for (const n of page) {
      if (left <= 0) return;
      after = { createdAt: n.createdAt, id: n.id };
      const settle = (emailStatus: 'NONE' | 'FAILED') =>
        prisma.notification.updateMany({ where: { id: n.id, emailStatus: 'PENDING', ...unclaimed() }, data: { emailStatus } });

      if (now.getTime() - n.createdAt.getTime() > EXPIRE_AFTER_MS) {
        await settle('NONE');
        totals.dropped++;
        continue;
      }
      if (n.emailAttempts >= MAX_ATTEMPTS) {
        // Its last attempt never reported back.
        await settle('FAILED');
        continue;
      }
      let to = recipients.get(n.userId);
      if (!to) recipients.set(n.userId, (to = await loadRecipient(n.userId)));
      const { user, prefs } = to;
      if (!user || user.status !== 'ACTIVE' || prefs?.emailEnabled === false) {
        await settle('NONE');
        totals.dropped++;
        continue;
      }
      if (prefs && inQuietHours(hourInZone(now, prefs.timezone), prefs.quietStartHour, prefs.quietEndHour)) {
        totals.held++;
        continue;
      }

      // Claim this attempt; if another instance got there first, skip.
      const claimed = await prisma.notification.updateMany({
        where: { id: n.id, emailStatus: 'PENDING', emailAttempts: n.emailAttempts, ...unclaimed() },
        data: { emailAttempts: n.emailAttempts + 1, emailClaimedAt: clock() },
      });
      if (claimed.count !== 1) continue;
      left--;

      try {
        await sendMail({ to: user.email, ...renderEmail(n, tenant.name, tenantUrl(tenant)) });
      } catch (err) {
        const exhausted = n.emailAttempts + 1 >= MAX_ATTEMPTS;
        logger.warn({ err, notificationId: n.id, attempt: n.emailAttempts + 1, exhausted }, 'notification e-mail failed');
        await prisma.notification.updateMany({
          where: { id: n.id },
          data: { emailClaimedAt: null, ...(exhausted ? { emailStatus: 'FAILED' } : {}) },
        });
        totals.failed++;
        continue;
      }
      // updateMany: the person may have deleted the notification meanwhile.
      await prisma.notification.updateMany({
        where: { id: n.id },
        data: { emailStatus: 'SENT', emailedAt: new Date(), emailClaimedAt: null },
      });
      totals.sent++;
    }
    if (page.length < PAGE) return;
  }
}

/** Processes every active tenant's queue once. Never throws: one bad tenant must not stop the rest. */
export async function dispatchPendingEmails(opts: { now?: Date; batch?: number } = {}): Promise<DispatchResult> {
  const now = opts.now ?? new Date();
  const totals: DispatchResult = { sent: 0, failed: 0, held: 0, dropped: 0 };
  const tenants = await basePrisma.tenant.findMany({
    where: { status: { in: ['ACTIVE', 'TRIAL'] } },
    select: { id: true, name: true, slug: true, customDomain: true },
  });
  for (const tenant of tenants) {
    try {
      await runWithTenant(tenant.id, () => processTenant(tenant, now, opts.batch ?? DEFAULT_BATCH, totals));
    } catch (err) {
      logger.error({ err, tenantId: tenant.id }, 'e-mail dispatch failed for tenant');
    }
  }
  return totals;
}

let timer: NodeJS.Timeout | null = null;

/** Stops the background notification e-mail dispatcher. */
export function stopEmailDispatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Starts the background sender; a tick is skipped while the previous one is still running. */
export function startEmailDispatcher(): () => void {
  const seconds = config.EMAIL_DISPATCH_INTERVAL_SECONDS;
  if (seconds <= 0) return () => {};
  if (timer) return stopEmailDispatcher;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const r = await dispatchPendingEmails();
      if (r.sent || r.failed) logger.info(r, 'notification e-mails processed');
    } finally {
      running = false;
    }
  }, seconds * 1000);
  timer.unref();
  return stopEmailDispatcher;
}
