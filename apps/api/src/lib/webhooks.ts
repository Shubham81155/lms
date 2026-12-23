import crypto from 'crypto';
import http from 'http';
import https from 'https';
import net from 'net';
import type { LookupAddress } from 'dns';
import dns from 'dns/promises';
import { runWithTenant } from '@enterprise-lms/database';
import { prisma, basePrisma } from './prisma';
import { logger } from './logger';
import { config } from '../config';
import { decryptSecret } from './mfa';

export const WEBHOOK_EVENTS = ['enrollment.completed', 'certificate.issued', 'quiz.submitted', 'user.provisioned', 'webhook.test'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const PRIVATE_V4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // carrier-grade NAT 100.64.0.0/10
  /^192\.0\.0\./,
  /^198\.1[89]\./,
  /^2(2[4-9]|[3-5]\d)\./, // IETF protocol, benchmarking, multicast and reserved
];

/** The eight 16-bit groups of an IPv6 address (dotted IPv4 tails included), or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip.split('%')[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parse = (s: string) => (s ? s.split(':').map((g) => parseInt(g, 16)) : []);
  const [head, tail] = text.split('::');
  if (tail === undefined) return parse(head);
  const left = parse(head);
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

const asIpv4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/**
 * True for an address no tenant-supplied URL may reach: loopback, private, link-local, unspecified, multicast, and
 * every IPv6 form that carries such an IPv4 address (mapped, compatible, translated, NAT64, 6to4).
 */
export function isBlockedIp(ip: string): boolean {
  const host = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIPv4(host)) return PRIVATE_V4.some((r) => r.test(host));
  const g = ipv6Groups(host);
  if (!g) return false;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(6)) return true; // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d
  if (zeros(5) && g[5] === 0xffff) return isBlockedIp(asIpv4(g[6], g[7])); // IPv4-mapped
  if (zeros(4) && g[4] === 0xffff && g[5] === 0) return isBlockedIp(asIpv4(g[6], g[7])); // IPv4-translated
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    // NAT64: the well-known prefix is judged by the IPv4 address it reaches; the local-use one is private.
    return g.slice(2, 6).some((x) => x !== 0) || isBlockedIp(asIpv4(g[6], g[7]));
  }
  if (g[0] === 0x2002) return isBlockedIp(asIpv4(g[1], g[2])); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff80) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

/**
 * Basic SSRF guard for tenant-supplied URLs: https only in production, and no literal loopback /
 * private / link-local addresses or localhost names. What a name resolves to is checked, and pinned, by
 * safeRequest(). Tests may target loopback.
 */
export function assertSafeWebhookUrl(raw: string): void {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }
  const prod = config.NODE_ENV === 'production';
  if (config.NODE_ENV === 'test') {
    if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) URLs are allowed');
    return;
  }
  if (u.protocol !== 'https:' && (prod || u.protocol !== 'http:')) throw new Error('Webhook URLs must use https');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error('Webhook URL host is not allowed');
  }
  if (isBlockedIp(host)) throw new Error('Webhook URL host is not allowed');
}

/** The addresses a tenant-supplied URL may be connected to. Throws when any is not allowed, or the name does not resolve. */
async function allowedAddresses(raw: string): Promise<LookupAddress[]> {
  assertSafeWebhookUrl(raw);
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  const family = net.isIP(host);
  if (family) return [{ address: host, family }];
  let found: LookupAddress[];
  try {
    found = await dns.lookup(host, { all: true });
  } catch {
    found = [];
  }
  if (found.length === 0) throw new Error('Webhook URL host could not be resolved');
  // Tests target loopback.
  if (config.NODE_ENV !== 'test' && found.some((a) => isBlockedIp(a.address))) throw new Error('Webhook URL host is not allowed');
  return found;
}

/** The same guard plus DNS: every address the name resolves to must be allowed. */
export async function assertSafeWebhookTarget(raw: string): Promise<void> {
  await allowedAddresses(raw);
}

export interface SafeResponse {
  status: number;
  ok: boolean;
  text(): string;
  json(): unknown;
}

const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * An HTTP request to a tenant-supplied URL. The name is resolved once and the connection goes to exactly the
 * addresses that were checked, so a name that answers differently the second time (DNS rebinding) gains nothing.
 * Redirects are not followed: a 3xx is simply not `ok`. Bodies over 1 MB are refused.
 */
export async function safeRequest(
  raw: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}
): Promise<SafeResponse> {
  const addresses = await allowedAddresses(raw);
  const lookup: net.LookupFunction = (_host, options, cb) => {
    if (options.all) return cb(null, addresses);
    const pick = addresses.find((a) => !options.family || a.family === options.family) ?? addresses[0];
    return cb(null, pick.address, pick.family);
  };
  const url = new URL(raw);
  const body = opts.body === undefined ? undefined : Buffer.from(opts.body);
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: opts.method ?? 'GET',
        headers: { ...opts.headers, ...(body ? { 'content-length': String(body.length) } : {}) },
        lookup,
        agent: false, // never a pooled connection made for someone else's check
        signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE_BYTES) res.destroy(new Error('The response is too large'));
          else chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status, ok: status >= 200 && status < 300, text: () => text, json: () => JSON.parse(text) });
        });
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const ENCRYPTED_SECRET_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{32}:[0-9a-f]+$/i;

/** Decrypts a stored webhook signing secret (iv:tag:cipher), falling back to plaintext for legacy or seeded rows. */
export function resolveWebhookSecret(stored: string): string {
  if (!ENCRYPTED_SECRET_PATTERN.test(stored)) return stored;
  return decryptSecret(stored);
}

export const signPayload = (secret: string, timestamp: string, body: string) =>
  crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

/** Seconds to wait before attempt 2, 3, 4, 5. After that the delivery is given up on. */
export const RETRY_DELAYS_SECONDS = [30, 120, 600, 3600];
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;

/** Network errors, timeouts, 5xx, 408 and 429 may succeed later; other 4xx mean the receiver refused it. */
const isRetryable = (statusCode: number | null) => statusCode === null || statusCode >= 500 || statusCode === 408 || statusCode === 429;

interface DeliverOptions {
  /** Which attempt this is (1 = first). */
  attempt?: number;
  /** Schedule a retry on a retryable failure. Off for the admin "send test event" button. */
  retry?: boolean;
}

async function deliver(
  endpoint: { id: string; url: string; secret: string },
  tenantId: string,
  event: string,
  body: string,
  opts: DeliverOptions = {}
) {
  const attempt = opts.attempt ?? 1;
  const ts = String(Math.floor(Date.now() / 1000));
  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    const signingSecret = resolveWebhookSecret(endpoint.secret);
    const res = await safeRequest(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lms-event': event,
        'x-lms-timestamp': ts,
        'x-lms-signature': `sha256=${signPayload(signingSecret, ts, body)}`,
        'x-lms-attempt': String(attempt),
      },
      body,
    });
    statusCode = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (err: unknown) {
    error = String(err instanceof Error ? err.message : err).slice(0, 300);
  }
  const success = error === null;
  const willRetry = !success && !!opts.retry && attempt < MAX_ATTEMPTS && isRetryable(statusCode);
  await prisma.webhookDelivery.create({
    data: {
      tenantId,
      endpointId: endpoint.id,
      event,
      statusCode,
      success,
      error,
      attempt,
      ...(willRetry ? { payload: body, nextAttemptAt: new Date(Date.now() + RETRY_DELAYS_SECONDS[attempt - 1] * 1000) } : {}),
    },
  });
  return { success, statusCode, error };
}

/**
 * Sends `event` to every active endpoint of the tenant subscribed to it. Fire-and-forget from the
 * caller's point of view (never throws); each attempt is recorded in WebhookDelivery and failed
 * attempts are retried with backoff by retryDueWebhooks(). The returned promise resolves when the
 * first attempts finished, which tests use to await delivery.
 * Must be called inside the tenant context.
 */
export function dispatchWebhook(tenantId: string, event: WebhookEvent, data: unknown): Promise<void> {
  const body = JSON.stringify({ id: crypto.randomUUID(), event, tenantId, createdAt: new Date().toISOString(), data });
  return (async () => {
    const endpoints = await prisma.webhookEndpoint.findMany({
      where: { tenantId, isActive: true, events: { has: event } },
      select: { id: true, url: true, secret: true },
    });
    await Promise.all(endpoints.map((e) => deliver(e, tenantId, event, body, { retry: true })));
  })().catch((err) => logger.warn({ err, event }, 'webhook dispatch failed'));
}

/** Retries deliveries that are due. Safe to run on several instances: each row is claimed once. */
export async function retryDueWebhooks(opts: { now?: Date; batch?: number } = {}): Promise<{ retried: number; dropped: number }> {
  const now = opts.now ?? new Date();
  const totals = { retried: 0, dropped: 0 };
  const tenants = await basePrisma.tenant.findMany({ where: { status: { in: ['ACTIVE', 'TRIAL'] } }, select: { id: true } });
  for (const { id: tenantId } of tenants) {
    try {
      await runWithTenant(tenantId, async () => {
        const due = await prisma.webhookDelivery.findMany({
          where: { tenantId, nextAttemptAt: { lte: now } },
          orderBy: { nextAttemptAt: 'asc' },
          take: opts.batch ?? 50,
        });
        for (const d of due) {
          // Claim: only the instance that clears nextAttemptAt proceeds.
          const claimed = await prisma.webhookDelivery.updateMany({
            where: { id: d.id, nextAttemptAt: d.nextAttemptAt },
            data: { nextAttemptAt: null, payload: null },
          });
          if (claimed.count !== 1 || !d.payload) continue;
          const endpoint = await prisma.webhookEndpoint.findFirst({
            where: { id: d.endpointId, tenantId, isActive: true, events: { has: d.event } },
            select: { id: true, url: true, secret: true },
          });
          if (!endpoint) {
            totals.dropped++;
            continue;
          }
          await deliver(endpoint, tenantId, d.event, d.payload, { attempt: d.attempt + 1, retry: true });
          totals.retried++;
        }
      });
    } catch (err) {
      logger.error({ err, tenantId }, 'webhook retry failed for tenant');
    }
  }
  return totals;
}

let timer: NodeJS.Timeout | null = null;

/** Stops the background webhook retry worker. */
export function stopWebhookRetryWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** Starts the background retry worker; a tick is skipped while the previous one is still running. */
export function startWebhookRetryWorker(): () => void {
  const seconds = config.WEBHOOK_RETRY_INTERVAL_SECONDS;
  if (seconds <= 0) return () => {};
  if (timer) return stopWebhookRetryWorker;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const r = await retryDueWebhooks();
      if (r.retried || r.dropped) logger.info(r, 'webhook retries processed');
    } finally {
      running = false;
    }
  }, seconds * 1000);
  timer.unref();
  return stopWebhookRetryWorker;
}

export { deliver as deliverWebhook };
