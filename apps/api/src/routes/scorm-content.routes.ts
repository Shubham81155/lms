import { Router, type Request, type Response, type NextFunction } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { rateLimitStore } from '../lib/rate-limit-store';
import { runWithTenant } from '@enterprise-lms/database';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { logger } from '../lib/logger';
import { storage } from '../lib/storage';
import { recordLessonsDone } from '../lib/completion';
import {
  coursesPlaying,
  isWithdrawn,
  launchUrl,
  mayPlay,
  safeEntryPath,
  scormContentOrigin,
  summarise,
  verifyLaunch,
  WITHDRAWN_MESSAGE,
  type LaunchClaims,
  type PackageFile,
} from '../lib/scorm';

// Mounted at /scorm-content and meant to be reached on SCORM_CONTENT_ORIGIN only (server.ts keeps other
// routes off that host). There is no session here: every URL carries a signed token for one learner and one
// package (lib/scorm signLaunch), so a package's scripts can read and save that learner's data for that
// package and nothing else. Layout under /scorm-content/<token>/:
//   __launch   the player page: provides the SCORM API (1.2 window.API, 2004 window.API_1484_11) and frames the package
//   __state    the learner's saved cmi data          __commit   saves it
//   <path>     the package's own files

const router = Router();

const appOrigin = () => new URL(config.APP_URL).origin;

/** Only the LMS may frame these pages; packages may run their own scripts but only talk to this origin. */
function contentHeaders(res: Response) {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Referrer-Policy', 'no-referrer'); // the token is in the URL
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self' data: blob:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
      "style-src 'self' 'unsafe-inline' data:",
      "img-src 'self' data: blob: https:",
      "media-src 'self' data: blob: https:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-src 'self'",
      "form-action 'self'",
      `frame-ancestors 'self' ${appOrigin()}`,
    ].join('; ')
  );
}

interface Ctx {
  claims: LaunchClaims;
  /** The courses whose lessons play the package (lib/scorm coursesPlaying). */
  courseIds: string[];
  pkg: { id: string; courseId: string; version: string; launchPath: string; filesJson: unknown; title: string };
}

/**
 * Packages only ever run on the content origin's host. Hostnames, not ports, are compared: browsers send
 * cookies to a host whatever the port, so in development localhost:4000 (where the session cookie of
 * localhost:3000 goes) must never serve a package, while 127.0.0.1 may.
 */
const onContentHost = (req: Request) => {
  const origin = scormContentOrigin();
  if (!origin) return false;
  const host = (req.publicHost ?? '').replace(/:\d+$/, '');
  return host === new URL(origin).hostname.toLowerCase();
};

/** Verifies the host, the token and that the learner still exists and may still play the package, then runs the rest inside the token's tenant. */
const withToken =
  (handler: (req: Request, res: Response, ctx: Ctx) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    if (!onContentHost(req)) return res.status(404).type('text/plain').send('Not found');
    const claims = verifyLaunch(String(req.params.token));
    if (!claims) return res.status(403).type('text/plain').send('This link has expired. Reopen the lesson.');
    return runWithTenant(claims.t, async () => {
      try {
        // A token outlives a deactivated or erased account; it must not keep reading or writing its data.
        const learner = await prisma.user.findFirst({
          where: { id: claims.u, tenantId: claims.t, status: 'ACTIVE', erasedAt: null },
          select: { id: true, role: true },
        });
        if (!learner) return res.status(403).type('text/plain').send('This link is no longer valid.');
        const pkg = await prisma.scormPackage.findFirst({
          where: { id: claims.p, tenantId: claims.t },
          select: {
            id: true,
            courseId: true,
            version: true,
            launchPath: true,
            filesJson: true,
            title: true,
            withdrawnAt: true,
            sourceFile: { select: { scanStatus: true } },
          },
        });
        if (!pkg) return res.status(404).type('text/plain').send('Not found');
        // Checked on every request, so an open lesson stops as soon as a scan withdraws the package.
        if (isWithdrawn(pkg)) return res.status(410).type('text/plain').send(WITHDRAWN_MESSAGE);
        // Nor may it outlive the learner's place in the course.
        const courseIds = await coursesPlaying(pkg);
        if (!(await mayPlay(learner, courseIds))) return res.status(403).type('text/plain').send('This link is no longer valid.');
        contentHeaders(res);
        await handler(req, res, { claims, pkg, courseIds });
      } catch (err) {
        next(err);
      }
    });
  };

/** The values a package may read but never write. */
async function readOnlyValues(version: string, userId: string, hasSaved: boolean): Promise<Record<string, string>> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } });
  const entry = hasSaved ? 'resume' : 'ab-initio';
  return version === '2004'
    ? {
        'cmi.learner_id': userId,
        'cmi.learner_name': `${u?.firstName ?? ''} ${u?.lastName ?? ''}`.trim(),
        'cmi.mode': 'normal',
        'cmi.credit': 'credit',
        'cmi.entry': entry,
      }
    : {
        'cmi.core.student_id': userId,
        'cmi.core.student_name': `${u?.lastName ?? ''}, ${u?.firstName ?? ''}`,
        'cmi.core.lesson_mode': 'normal',
        'cmi.core.credit': 'credit',
        'cmi.core.entry': entry,
      };
}

const defaults = (version: string): Record<string, string> =>
  version === '2004'
    ? { 'cmi.completion_status': 'unknown', 'cmi.success_status': 'unknown' }
    : { 'cmi.core.lesson_status': 'not attempted' };

/** GET /scorm-content/:token/__state */
router.get(
  '/:token/__state',
  withToken(async (_req, res, { claims, pkg }) => {
    const attempt = await prisma.scormAttempt.findUnique({
      where: { packageId_userId: { packageId: pkg.id, userId: claims.u } },
      select: { cmiJson: true },
    });
    const saved = (attempt?.cmiJson ?? {}) as Record<string, string>;
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ cmi: { ...defaults(pkg.version), ...saved, ...(await readOnlyValues(pkg.version, claims.u, !!attempt)) } });
  })
);

const commitSchema = z.object({
  cmi: z
    .record(z.string().max(255), z.string().max(65_536))
    .refine((c) => Object.keys(c).length <= 2000, 'Too many values')
    .refine((c) => Object.entries(c).reduce((n, [k, v]) => n + k.length + v.length, 0) <= 1024 * 1024, 'Too much data'),
});

/** Saves are database writes on a session-less origin: limited per learner and package, as a whole class can share one address. */
const commitLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: (req) => {
    const claims = verifyLaunch(String(req.params.token));
    return claims ? `${claims.t}:${claims.u}:${claims.p}` : ipKeyGenerator(req.ip ?? '');
  },
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: rateLimitStore('scorm-commit'),
  passOnStoreError: true,
  message: { error: 'Too many saves. Try again shortly.', code: 'RATE_LIMITED' },
});

/** POST /scorm-content/:token/__commit {cmi}: saves the learner's data; a completed package finishes its lessons. */
router.post(
  '/:token/__commit',
  commitLimiter,
  withToken(async (req, res, { claims, pkg, courseIds }) => {
    const parsed = commitSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid SCORM data' });
    const readOnly = await readOnlyValues(pkg.version, claims.u, true);
    const cmi = Object.fromEntries(Object.entries(parsed.data.cmi).filter(([k]) => !(k in readOnly) && k.startsWith('cmi.')));
    const summary = summarise(pkg.version, cmi);

    const where = { packageId_userId: { packageId: pkg.id, userId: claims.u } };
    await prisma.scormAttempt.upsert({
      where,
      create: {
        tenantId: claims.t,
        packageId: pkg.id,
        userId: claims.u,
        cmiJson: cmi,
        status: summary.status,
        scorePercent: summary.scorePercent,
      },
      update: { cmiJson: cmi, status: summary.status, scorePercent: summary.scorePercent },
    });
    if (summary.completed)
      await prisma.scormAttempt.updateMany({
        where: { packageId: pkg.id, userId: claims.u, completedAt: null },
        data: { completedAt: new Date() },
      });
    const attempt = await prisma.scormAttempt.findUnique({ where, select: { completedAt: true } });
    const completedAt = attempt?.completedAt ?? null;

    // Every save of a completed package finishes its lessons for an enrolled learner. That changes nothing the second
    // time, and makes up for a first time that failed, came before the enrolment, or before the lesson was added.
    if (summary.completed) {
      const enrolled = await prisma.enrollment.findMany({
        where: { courseId: { in: courseIds }, userId: claims.u, status: { not: 'DROPPED' } },
        select: { courseId: true },
      });
      for (const { courseId } of enrolled) {
        try {
          const lessons = await prisma.lesson.findMany({ where: { scormPackageId: pkg.id, module: { courseId } }, select: { id: true } });
          if (lessons.length)
            await recordLessonsDone(
              claims.t,
              courseId,
              claims.u,
              lessons.map((l) => l.id)
            );
        } catch (err) {
          logger.warn({ err, packageId: pkg.id, courseId }, 'Could not record SCORM completion; the next save tries again');
        }
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ status: summary.status, scorePercent: summary.scorePercent, completed: !!completedAt });
  })
);

/** GET /scorm-content/:token/__launch: the player page. */
router.get(
  '/:token/__launch',
  withToken(async (_req, res, { pkg }) => {
    res.setHeader('Cache-Control', 'no-store');
    res
      .type('html')
      .send(
        launcherHtml(pkg.title, pkg.version, launchUrl(pkg.launchPath, pkg.filesJson as object as Record<string, unknown>), appOrigin())
      );
  })
);

/** GET /scorm-content/:token/<path>: the package's own files. */
router.get(
  '/:token/*',
  withToken(async (req, res, { pkg }) => {
    // Express has already decoded the path.
    const rel = safeEntryPath(String((req.params as Record<string, string>)[0] ?? ''));
    const file = rel ? (pkg.filesJson as Record<string, PackageFile>)[rel] : undefined;
    if (!file) return res.status(404).type('text/plain').send('Not found');
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Length', String(file.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const stream = await storage().open(file.key);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  })
);

/** JSON for embedding in a <script>: "<" is escaped so the data can never close the tag. */
const js = (v: unknown) =>
  JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
const html = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The player page: implements the SCORM run-time API in memory (loaded from __state before the package
 * starts, so reads are synchronous as SCORM requires), saves through __commit, and tells the LMS page that
 * framed it when the package reports progress. `launch` is the start page's link (lib/scorm launchUrl).
 */
export function launcherHtml(title: string, version: string, launch: string, parentOrigin: string): string {
  const script = `
(function () {
  var VERSION = ${js(version)}, LAUNCH = ${js(launch)}, PARENT = ${js(parentOrigin)};
  var base = location.pathname.replace(/__launch$/, '');
  var cmi = {}, started = false, ended = false, dirty = false, pending = 0, lastError = '0';
  var ERR = { '0': 'No error', '101': 'General exception', '201': 'Invalid argument', '301': 'Not initialized', '401': 'Not implemented', '403': 'Element is read only' };
  var READ_ONLY = VERSION === '2004'
    ? ['cmi.learner_id', 'cmi.learner_name', 'cmi.mode', 'cmi.credit', 'cmi.entry']
    : ['cmi.core.student_id', 'cmi.core.student_name', 'cmi.core.lesson_mode', 'cmi.core.credit', 'cmi.core.entry'];
  function tell(r) { try { parent.postMessage({ type: 'lms-scorm', status: r.status, scorePercent: r.scorePercent, completed: r.completed }, PARENT); } catch (e) {} }
  // leaving: the page is going away. Browsers refuse a keepalive request over 64 KB, so a larger one is sent plainly.
  function save(leaving) {
    if (!dirty && !leaving) return true;
    dirty = false; pending++;
    var out = {};
    for (var k in cmi) if (READ_ONLY.indexOf(k) < 0) out[k] = cmi[k];
    var body = JSON.stringify({ cmi: out });
    fetch(base + '__commit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, keepalive: !!leaving && new Blob([body]).size < 60000, credentials: 'omit' })
      .then(function (r) { if (!r.ok) { dirty = true; return null; } return r.json(); }).then(function (r) { if (r) tell(r); }).catch(function () { dirty = true; })
      .then(function () { pending--; });
    return true;
  }
  function get(k) {
    lastError = '0';
    if (k in cmi) return cmi[k];
    if (/\\._count$/.test(k)) return '0';
    if (/\\._children$/.test(k)) return '';
    return '';
  }
  function set(k, v) {
    if (READ_ONLY.indexOf(k) >= 0) { lastError = '403'; return 'false'; }
    if (typeof k !== 'string' || k.indexOf('cmi.') !== 0) { lastError = '201'; return 'false'; }
    cmi[k] = String(v); dirty = true; lastError = '0';
    var m = /^(cmi\\.(?:core\\.)?(?:interactions|objectives))\\.(\\d+)\\./.exec(k);
    if (m) { var n = Number(m[2]) + 1, c = m[1] + '._count'; if (!(Number(cmi[c]) >= n)) cmi[c] = String(n); }
    return 'true';
  }
  function init() { started = true; ended = false; lastError = '0'; return 'true'; }
  function finish() { dirty = true; save(false); ended = true; return 'true'; }
  var common = {
    GetLastError: function () { return lastError; },
    GetErrorString: function (c) { return ERR[c] || ''; },
    GetDiagnostic: function (c) { return ERR[c] || ''; }
  };
  window.API = {
    LMSInitialize: init, LMSFinish: finish, LMSGetValue: get, LMSSetValue: set,
    LMSCommit: function () { return save(false) ? 'true' : 'false'; },
    LMSGetLastError: common.GetLastError, LMSGetErrorString: common.GetErrorString, LMSGetDiagnostic: common.GetDiagnostic
  };
  window.API_1484_11 = {
    Initialize: init, Terminate: finish, GetValue: get, SetValue: set,
    Commit: function () { return save(false) ? 'true' : 'false'; },
    GetLastError: common.GetLastError, GetErrorString: common.GetErrorString, GetDiagnostic: common.GetDiagnostic
  };
  setInterval(function () { if (started) save(false); }, 30000); // after finish too: a save that failed is tried again
  addEventListener('pagehide', function () { if (started && (!ended || dirty || pending)) save(true); });
  fetch(base + '__state', { credentials: 'omit' }).then(function (r) { return r.json(); }).then(function (s) {
    cmi = s.cmi || {};
    var f = document.getElementById('sco');
    f.src = base + LAUNCH;
  }).catch(function () { document.getElementById('msg').textContent = 'This lesson could not be loaded. Reopen it.'; });
})();`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)}</title>
<style>html,body{margin:0;height:100%;background:#fff;font:14px system-ui,sans-serif}iframe{border:0;width:100%;height:100%;display:block}#msg{position:absolute;top:1rem;left:1rem;color:#555}</style>
</head>
<body>
<p id="msg"></p>
<iframe id="sco" title="${html(title)}" allow="fullscreen; autoplay"></iframe>
<script>${script}</script>
</body>
</html>`;
}

export default router;
