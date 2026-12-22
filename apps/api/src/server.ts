import type http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { extractToken, verifyToken } from './middleware/auth';
import { config } from './config';
import { AuditSanitizer } from '@enterprise-lms/security';
import { logger } from './lib/logger';
import { requestId, sendError } from './lib/http';
import { findRlsBypassReason } from '@enterprise-lms/database';
import { prisma, basePrisma } from './lib/prisma';
import { lookupTenant } from './lib/tenant';
import { TENANT_SUSPENDED_MESSAGE, tenantIsBlocked } from './lib/session';
import { ORG_SLUG } from './lib/organizations';
import { baseDomainHost, hstsHeaderFor, isUnderBaseDomain, platformHostnames } from './lib/platform-hosts';
import { resolveFeatures } from './lib/features';
import { readThrough } from './lib/cache';
import * as rateLimitStoreModule from './lib/rate-limit-store';
import { rateLimitStore, redisHealthy } from './lib/rate-limit-store';
import { httpMetrics, metricsHandler } from './lib/metrics';

import { apiMounts, rawBodyMounts } from './mounts';
import { buildOpenApi } from './openapi/spec';
import internalTlsRoutes from './routes/internal-tls.routes';
import { virusScanner } from './lib/virus-scan';
import { captchaEnabled } from './lib/captcha';
import { startAllWorkers } from './worker';

const app = express();
const PORT = config.PORT;

app.use(requestId);
app.use(httpMetrics);

// Needed for correct client IPs (rate limiting, audit) when behind a reverse proxy.
if (config.TRUST_PROXY > 0) {
  app.set('trust proxy', config.TRUST_PROXY);
} else {
  // In development, trust loopback proxies (e.g. Next.js rewriting from port 3000 to port 4000)
  app.set('trust proxy', 'loopback');
}

// =========================================================
// 1. ENTERPRISE SECURITY & COMPLIANCE MIDDLEWARE
// =========================================================

// Helmet with enterprise CSP & clickjacking protection (configurable for LTI)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        frameAncestors: ["'self'", 'https://*.canvaslms.com', 'https://*.blackboard.com'], // Whitelisted LMS tool consumers
      },
    },
    hsts: false, // set per host below
  })
);

// HSTS with includeSubDomains only on the platform's own hosts (see hstsHeaderFor).
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', hstsHeaderFor(req.hostname));
  next();
});

// Only configured browser origins may make credentialed cross-origin calls.
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || config.corsOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  })
);
// Signed provider callbacks need the raw bytes, so they are mounted ahead of the JSON parser.
for (const m of rawBodyMounts) app.use(m.prefix, m.router);
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

// =========================================================
// 2. TENANT HINT RESOLVER
// =========================================================
// Pre-authentication only. The x-tenant-id header and the request host are *hints* used by
// public routes (login, tenant branding) to look up a tenant in the database. Once a request is
// authenticated the tenant comes from the verified token (middleware/auth.ts), never from here.
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The organisation slug a host names. Under TENANT_BASE_DOMAIN only `<slug>.<base>` counts (the base itself
 * names none); without it, the first label of any multi-label host is tried, as before.
 */
function subdomainSlug(host: string): string {
  const base = config.TENANT_BASE_DOMAIN?.split(':')[0];
  if (base) {
    if (!host.endsWith(`.${base}`)) return '';
    const sub = host.slice(0, -(base.length + 1));
    return ORG_SLUG.test(sub) ? sub : '';
  }
  const first = host.split('.')[0];
  return host.includes('.') && !IPV4.test(host) && first !== 'www' ? first : '';
}

const PLATFORM_HOSTS = platformHostnames();

const tenantResolver = (req: Request, _res: Response, next: NextFunction) => {
  const headerTenant = req.headers['x-tenant-id'];
  // Behind the Next.js proxy / a load balancer the original host arrives in X-Forwarded-Host.
  // It is only believed when a trusted proxy is configured, otherwise clients could spoof it. Of several
  // values the rightmost is the one the nearest proxy added; anything to its left came from the client.
  // (Next.js rewrites send a single value, the Host header of the request they received.)
  const forwarded = config.TRUST_PROXY > 0 ? req.headers['x-forwarded-host'] : undefined;
  const forwardedHost = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? ''))
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
    .pop();
  const rawHost = (forwardedHost ?? String(req.headers.host ?? '')).trim().toLowerCase();
  const host = rawHost.split(':')[0];
  const hasDomain = host.includes('.') && !IPV4.test(host);
  // Under TENANT_BASE_DOMAIN a host names an organisation by its subdomain only: never as a custom domain
  // (so none can claim another's address), and an unknown subdomain names no organisation at all. The base
  // itself and the platform's own hosts (APP_URL, API_PUBLIC_URL, ...) keep the default organisation.
  const underBase = isUnderBaseDomain(host);
  const onSubdomain = underBase && host !== baseDomainHost() && !PLATFORM_HOSTS.includes(host);

  req.publicHost = rawHost;

  req.tenantHints = [
    typeof headerTenant === 'string' ? headerTenant.trim() : '',
    hasDomain && !underBase ? host : '', // custom domain, e.g. learn.university.edu
    subdomainSlug(host), // <slug>.<TENANT_BASE_DOMAIN>
    onSubdomain ? '' : config.DEFAULT_TENANT_SLUG,
  ].filter(Boolean);

  next();
};

app.use(tenantResolver);

// With a SCORM content origin configured, that host answers only /scorm-content (and health checks), and
// other hosts never serve /scorm-content: package scripts stay on an origin with no session and no API.
if (config.SCORM_CONTENT_ORIGIN) {
  const contentHost = new URL(config.SCORM_CONTENT_ORIGIN).host.toLowerCase();
  app.use((req: Request, res: Response, next: NextFunction) => {
    const onContentHost = (req.publicHost ?? '') === contentHost;
    const contentPath = req.path.startsWith('/scorm-content/');
    if (onContentHost !== contentPath && !['/health', '/ready'].includes(req.path)) return res.status(404).json({ error: 'Not found' });
    next();
  });
}

// Baseline abuse protection for every API call; login and token flows have stricter limits of their
// own (auth.routes.ts). Signed provider callbacks are mounted above and are not limited here.
// Counted per signed-in person, else per address: a classroom behind one address must not share one allowance in an exam.
const apiLimiterOptions = {
  windowMs: 60_000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req: Request) => {
    const token = extractToken(req);
    const session = token ? verifyToken(token) : null;
    return session ? `user:${session.id}` : ipKeyGenerator(req.ip ?? '');
  },
} as const;
app.use(
  '/api/v1',
  rateLimit({
    ...apiLimiterOptions,
    limit: config.API_RATE_LIMIT_MAX,
    store: rateLimitStore('api'),
    passOnStoreError: true,
    message: { error: 'Too many requests. Slow down and try again shortly.', code: 'RATE_LIMITED' },
  })
);
app.use(
  '/api/v1',
  rateLimit({
    ...apiLimiterOptions,
    limit: config.API_WRITE_RATE_LIMIT_MAX,
    store: rateLimitStore('api-write'),
    passOnStoreError: true,
    skip: (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS',
    message: { error: 'Too many changes in a short time. Try again shortly.', code: 'RATE_LIMITED' },
  })
);

// =========================================================
// 3. STRUCTURED REQUEST LOGGING
// =========================================================
// One JSON line per request. Bodies are never logged unless LOG_REQUEST_BODIES=true, and then
// only after masking. The durable audit trail is the AuditLog table, written by the routes.
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  res.on('finish', () => {
    logger.info(
      {
        requestId: req.id,
        tenantId: req.tenantId,
        userId: req.user?.id,
        method: req.method,
        // SCORM content URLs carry a learner's token; it is not logged.
        path: req.originalUrl.split('?')[0].replace(/^\/scorm-content\/[^/]+/, '/scorm-content/<token>'),
        statusCode: res.statusCode,
        durationMs: Date.now() - start,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        ...(config.LOG_REQUEST_BODIES ? { payload: AuditSanitizer.sanitize(req.body || {}) } : {}),
      },
      'request'
    );
  });
  next();
});

// =========================================================
// 4. CORE API ROUTES
// =========================================================

// Liveness: the process is up. Says nothing about compliance; the measured posture is the
// authenticated GET /api/v1/admin/compliance report.
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString(), service: 'enterprise-lms-api' });
});

// Readiness: only report ready when the database answers (and Redis, when one is configured), so load balancers
// stop routing to an instance that has lost it. `checks` says which dependency failed.
app.get('/ready', async (_req: Request, res: Response) => {
  const checks: Record<string, 'ok' | 'failed' | 'skipped'> = { database: 'ok', redis: 'skipped' };
  try {
    await basePrisma.$queryRaw`SELECT 1`;
  } catch (error) {
    logger.error({ err: error }, 'readiness check failed: database');
    checks.database = 'failed';
  }
  const redis = await redisHealthy();
  if (redis !== null) checks.redis = redis ? 'ok' : 'failed';
  if (Object.values(checks).includes('failed')) return res.status(503).json({ status: 'unavailable', checks });
  return res.json({ status: 'ready', timestamp: new Date().toISOString(), checks });
});

// Prometheus metrics. Off (404) without METRICS_TOKEN; otherwise Authorization: Bearer <METRICS_TOKEN>. Meant for the
// monitoring system on the internal network: the public proxy should not route it (deploy/Caddyfile).
app.get('/metrics', metricsHandler);

// The reverse proxy's on-demand TLS check (which hosts may get a certificate). Off without TLS_ASK_SECRET.
app.use('/internal/tls', internalTlsRoutes);

// Machine-readable description of this API (OpenAPI 3), generated from the mounted routes.
let openApiDocument: ReturnType<typeof buildOpenApi> | undefined;
app.get('/api/v1/openapi.json', (_req: Request, res: Response) => {
  openApiDocument ??= buildOpenApi();
  res.json(openApiDocument);
});

// Tenant Metadata & Branding Endpoint (public; used to brand the login page)
app.get('/api/v1/tenant/config', async (req: Request, res: Response) => {
  try {
    const resolved = await lookupTenant(req.tenantHints);
    if (!resolved) return res.status(404).json({ error: 'Tenant not found' });
    // A suspended organisation still exists: say so, rather than that nobody uses the address.
    if (tenantIsBlocked(resolved.status)) return res.status(403).json({ error: TENANT_SUSPENDED_MESSAGE, code: 'TENANT_SUSPENDED' });

    // Public, identical for every visitor of the organisation and read on every page load of its login screen: the one
    // hot read-mostly endpoint that is cached (lib/cache.ts; Redis only, 30 s). The tenant is still resolved above on
    // every request, so a suspension takes effect at once; the branding and plan flags below are removed from the cache
    // by whoever changes them (PATCH /admin/tenant, the operator plan update, billing).
    const body = await readThrough(resolved.id, 'tenant-config', 'v1', 30, async () => {
      const tenant = await prisma.tenant.findUnique({
        where: { id: resolved.id },
        select: {
          id: true,
          slug: true,
          name: true,
          logoUrl: true,
          faviconUrl: true,
          primaryColor: true,
          secondaryColor: true,
          tier: true,
          featureFlags: true,
        },
      });
      if (!tenant) return undefined;
      return {
        tenantId: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        theme: {
          primaryColor: tenant.primaryColor,
          secondaryColor: tenant.secondaryColor,
          logoUrl: tenant.logoUrl,
          faviconUrl: tenant.faviconUrl,
        },
        features: resolveFeatures(tenant.tier, tenant.featureFlags),
      };
    });
    if (!body) return res.status(404).json({ error: 'Tenant not found' });
    return res.json(body);
  } catch (error) {
    logger.error({ err: error }, 'Error in GET /api/v1/tenant/config');
    return res.status(500).json({ error: 'Failed to load tenant configuration' });
  }
});

// =========================================================
// 5. MODULAR ROUTE MOUNTING
// =========================================================

for (const m of apiMounts) app.use(m.prefix, m.router); // order, and the root-mounted routers that come last, are defined in mounts.ts

// =========================================================
// 6. 404 & GLOBAL ERROR HANDLING
// =========================================================

// Catch-all 404 Handler
app.use((req: Request, res: Response) => {
  sendError(req, res, 404, 'Endpoint not found');
});

// Global Centralized Error Handler. Route handlers handle their own errors (lib/http.ts); this
// catches what escapes middleware, such as malformed JSON bodies. Internals are never returned.
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const errObj = err as { type?: string; message?: string } | undefined;
  if (errObj?.type === 'entity.parse.failed') return sendError(req, res, 400, 'Request body is not valid JSON');
  if (errObj?.type === 'entity.too.large') return sendError(req, res, 413, 'Request body is too large');

  logger.error(
    { err, requestId: req.id, method: req.method, path: req.originalUrl.replace(/^\/scorm-content\/[^/?]+/, '/scorm-content/<token>') },
    'unhandled error'
  );
  const body: Record<string, unknown> = { error: 'Internal Server Error', requestId: req.id };
  if (config.NODE_ENV === 'development') body.detail = errObj?.message;
  res.status(500).json(body);
});

// =========================================================
// 7. SERVER START
// =========================================================
async function verifyTenantIsolation(): Promise<void> {
  try {
    const reason = await findRlsBypassReason(basePrisma);
    if (!reason) return;
    const message = `Row-level security is NOT enforced: ${reason}. Connect the API (DATABASE_URL) as the non-privileged lms_app role.`;
    if (config.NODE_ENV === 'production') {
      logger.fatal(message);
      process.exit(1);
    }
    logger.warn(`${message} Tenant isolation currently relies on application queries only.`);
  } catch (error) {
    logger.warn({ err: error }, 'Could not verify row-level security (is the database reachable?)');
    if (config.NODE_ENV === 'production') process.exit(1);
  }
}

export interface ShutdownDeps {
  server: Pick<http.Server, 'close'> & { closeAllConnections?: () => void };
  stopWorkers?: (() => void) | null;
  disconnectPrisma?: () => Promise<void>;
  closeRedis?: () => Promise<void> | void;
  timeoutMs?: number;
}

/**
 * Drains the HTTP server, stops background workers, disconnects Prisma, and closes Redis cleanly.
 */
export async function gracefulShutdown(signal: string, deps: ShutdownDeps): Promise<void> {
  logger.info({ signal }, 'shutdown signal received, draining connections');
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      logger.warn({ signal }, 'graceful shutdown timed out waiting for connections to close');
      deps.server.closeAllConnections?.();
      done();
    }, deps.timeoutMs ?? 10_000);
    forceTimer.unref();

    deps.server.close((err) => {
      if (err) logger.warn({ err }, 'error closing HTTP server');
      done();
    });
  });

  deps.stopWorkers?.();

  await Promise.allSettled([
    (async () => {
      try {
        await (deps.disconnectPrisma ? deps.disconnectPrisma() : basePrisma.$disconnect());
      } catch (err) {
        logger.warn({ err }, 'error disconnecting Prisma during shutdown');
      }
    })(),
    (async () => {
      try {
        const closeFn = deps.closeRedis ?? (rateLimitStoreModule as { closeRedis?: () => Promise<void> | void }).closeRedis;
        await closeFn?.();
      } catch (err) {
        logger.warn({ err }, 'error closing Redis during shutdown');
      }
    })(),
  ]);
}

if (config.NODE_ENV !== 'test') {
  verifyTenantIsolation().then(() => {
    const server = app.listen(PORT, () => {
      logger.info({ port: PORT }, 'Enterprise LMS API listening');
    });
    const stopWorkers = config.WORKERS_ENABLED ? startAllWorkers() : null;
    if (!config.WORKERS_ENABLED) {
      logger.info('Background workers disabled (WORKERS_ENABLED=false)');
    }
    if (!virusScanner() && config.NODE_ENV === 'production') {
      logger.warn('Uploads are not scanned for viruses: set CLAMAV_URL (e.g. tcp://clamav:3310) to a ClamAV daemon.');
    }
    if (!captchaEnabled() && config.NODE_ENV === 'production' && config.ORG_REGISTRATION_ENABLED) {
      logger.warn('Organisation registration has no CAPTCHA: set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY (Cloudflare Turnstile).');
    }

    let shuttingDown = false;
    const handleSignal = (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      void gracefulShutdown(signal, { server, stopWorkers }).finally(() => {
        process.exit(0);
      });
    };

    process.on('SIGTERM', () => handleSignal('SIGTERM'));
    process.on('SIGINT', () => handleSignal('SIGINT'));
  });
}

export { app };
export default app;
