import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { runWithTenant } from '@enterprise-lms/database';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Personal data and background mail: what the export shows and leaves out, what erasure removes (and retries),
// notification claims and quiet hours, breach notices sent once, retention previews, digests after e-mail is off,
// the grievance officer form, and the audit export's truncation header. Real PostgreSQL and RLS.

const PASSWORD = 'CorrectHorse1!';
const DAY = 24 * 60 * 60 * 1000;
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let mailer: typeof import('../src/lib/mailer.js');
let storageLib: typeof import('../src/lib/storage.js');
const outbox: { to: string; subject: string }[] = [];
let onSend: (() => Promise<void>) | null = null;
const stored = new Set<string>();
let storageBroken = false;

beforeAll(async () => {
  process.env.LOGIN_RATE_LIMIT_MAX = '1000';
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-a', slug: 'acme', name: 'Acme College', tier: 'ENTERPRISE' } });
  await admin.tenant.create({ data: { id: 't-b', slug: 'beta', name: 'Beta College', tier: 'ENTERPRISE' } });
  await user('a-admin', 't-a', 'TENANT_ADMIN');
  await user('b-admin', 't-b', 'TENANT_ADMIN');
  for (const id of ['s1', 's2', 's3', 's4']) await user(id, 't-a', 'STUDENT');
  await admin.course.create({ data: { id: 'c1', tenantId: 't-a', code: 'C1', title: 'C1', status: 'PUBLISHED' } });
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  mailer = await import('../src/lib/mailer.js');
  storageLib = await import('../src/lib/storage.js');
  const real = storageLib.localDriver('unused');
  storageLib.setStorageDriver(
    new Proxy(real, {
      get(t, k) {
        if (k === 'delete')
          return async (key: string) => {
            if (storageBroken) throw new Error('storage is down');
            stored.delete(key);
          };
        return Reflect.get(t, k);
      },
    })
  );
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

beforeEach(async () => {
  outbox.length = 0;
  onSend = null;
  storageBroken = false;
  mailer.setMailer({
    mode: 'smtp',
    async send(m) {
      await onSend?.();
      outbox.push(m);
    },
  });
  await admin.notification.deleteMany();
  await admin.notificationPreference.deleteMany();
});

function user(id: string, tenantId: string, role: GlobalRole) {
  return admin.user.create({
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
}

async function as(who: string, tenant = 'acme') {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', tenant)
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login as ${who}`).toBe(200);
  return agent;
}

const answers = {
  submittedAnswers: { q: 'my essay about home' },
  grading: { q: { awardedPoints: 3, maxPoints: 5, isCorrect: null, needsManualGrading: false, gradedBy: 'teacher-7' } },
  pendingManual: [],
};
async function quizWithAttempt(id: string, reviewPolicy: string, userId: string) {
  await admin.quiz.create({ data: { id, tenantId: 't-a', courseId: 'c1', title: id, reviewPolicy, maxAttempts: 3 } });
  await admin.quizSubmission.create({
    data: { id: `${id}-sub`, quizId: id, userId, maxScore: 5, score: 3, submittedAt: new Date(), answersJson: answers },
  });
}
async function file(id: string, ownerId: string, purpose: string, courseId: string | null = null) {
  const storageKey = `t-a/${randomUUID()}`;
  stored.add(storageKey);
  await admin.storedFile.create({
    data: {
      id,
      tenantId: 't-a',
      ownerId,
      courseId,
      purpose,
      storageKey,
      filename: `${id}.png`,
      contentType: 'image/png',
      sizeBytes: 3,
      sha256: 'x',
    },
  });
  return storageKey;
}

describe('the personal data export', () => {
  it("follows each quiz's review policy and leaves out grades that are not approved", async () => {
    await quizWithAttempt('quiz-score', 'SCORE_ONLY', 's1');
    await quizWithAttempt('quiz-resp', 'RESPONSES', 's1');
    await admin.course.create({ data: { id: 'c2', tenantId: 't-a', code: 'C2', title: 'C2', status: 'PUBLISHED' } });
    const grade = (courseId: string, status: string) => ({
      data: { tenantId: 't-a', courseId, userId: 's1', rawPercent: 61, curvedPercent: 61, letter: 'D', status, breakdownJson: {} },
    });
    await admin.courseGrade.create(grade('c1', 'SUBMITTED'));
    await admin.courseGrade.create(grade('c2', 'APPROVED'));

    const res = await (await as('s1')).get('/api/v1/privacy/me/export');
    expect(res.status).toBe(200);
    const attempt = (quizId: string) => res.body.quizAttempts.find((a: { quizId: string }) => a.quizId === quizId);
    // The person's own answers are always theirs; the marks per question follow the policy.
    expect(attempt('quiz-score')).toMatchObject({ score: 3, answersJson: { submittedAnswers: { q: 'my essay about home' } } });
    expect(attempt('quiz-score').answersJson.grading).toBeUndefined();
    expect(attempt('quiz-resp').answersJson.grading.q).toEqual({
      awardedPoints: 3,
      maxPoints: 5,
      isCorrect: null,
      needsManualGrading: false,
    });
    expect(res.body.courseGrades.map((g: { courseId: string }) => g.courseId)).toEqual(['c2']);
  });

  it('holds the rest of what is kept about the person, without keys or internal notes', async () => {
    await admin.passkey.create({
      data: { tenantId: 't-a', userId: 's1', credentialId: 'cred-secret', publicKey: 'pub-secret', name: 'My phone' },
    });
    const key = await file('f-export', 's1', 'ASSIGNMENT_SUBMISSION', 'c1');
    await admin.deadlineExtension.create({
      data: { tenantId: 't-a', userId: 's1', quizId: 'quiz-resp', dueAt: new Date(), reason: 'was ill' },
    });
    await admin.dataRequest.create({
      data: {
        tenantId: 't-a',
        requesterId: 's1',
        kind: 'OTHER',
        details: 'please',
        notes: 'internal-note',
        dueAt: new Date(Date.now() + DAY),
      },
    });
    const m = await admin.module.create({ data: { courseId: 'c1', title: 'm' } });
    const l = await admin.lesson.create({ data: { moduleId: m.id, title: 'l', contentType: 'RICHTEXT' } as never });
    await admin.lessonProgress.create({ data: { tenantId: 't-a', courseId: 'c1', userId: 's1', lessonId: l.id } });

    const { body } = await (await as('s1')).get('/api/v1/privacy/me/export');
    expect(body.passkeys).toMatchObject([{ name: 'My phone' }]);
    expect(body.uploads).toMatchObject([{ id: 'f-export', filename: 'f-export.png' }]);
    expect(body.deadlineExtensions).toMatchObject([{ reason: 'was ill' }]);
    expect(body.dataRequests).toMatchObject([{ kind: 'OTHER', details: 'please' }]);
    expect(body.lessonProgress).toMatchObject([{ lessonId: l.id }]);
    const text = JSON.stringify(body);
    for (const secret of ['cred-secret', 'pub-secret', 'internal-note', key]) expect(text).not.toContain(secret);
  });
});

describe('erasure', () => {
  it('scrubs what the person wrote, keeps scores, and tries files again that storage would not delete', async () => {
    await quizWithAttempt('quiz-erase', 'RESPONSES', 's2');
    await admin.assignment.create({ data: { id: 'as', tenantId: 't-a', courseId: 'c1', title: 'A', instructions: 'x', maxPoints: 10 } });
    await admin.assignmentSubmission.create({ data: { id: 'as-s2', assignmentId: 'as', userId: 's2', submissionText: 'text', grade: 7 } });
    await admin.gradeAppeal.create({
      data: { tenantId: 't-a', submissionId: 'as-s2', courseId: 'c1', userId: 's2', reason: 'my mother is ill', response: 'Dear s2' },
    });
    await admin.forumFlag.create({
      data: { tenantId: 't-a', reporterId: 's2', targetType: 'POST', targetId: 'p', reason: 'he insulted me' },
    });
    await admin.deadlineExtension.create({
      data: { tenantId: 't-a', userId: 's2', quizId: 'quiz-erase', dueAt: new Date(), reason: 'surgery' },
    });
    await admin.dataRequest.create({
      data: {
        id: 'dr-s2',
        tenantId: 't-a',
        requesterId: 's2',
        kind: 'CORRECTION',
        details: 'my address is',
        dueAt: new Date(Date.now() + 20 * DAY),
      },
    });
    const avatar = await file('f-avatar', 's2', 'AVATAR');
    const media = await file('f-media', 's2', 'LESSON_MEDIA', 'c1');

    const { eraseUser } = await import('../src/lib/privacy.js');
    storageBroken = true;
    await runWithTenant('t-a', () => eraseUser('s2', 't-a'));

    const sub = await admin.quizSubmission.findUniqueOrThrow({ where: { id: 'quiz-erase-sub' } });
    expect(sub.score).toBe(3);
    expect(sub.answersJson).toMatchObject({ submittedAnswers: {}, grading: { q: { awardedPoints: 3 } } });
    expect(await admin.gradeAppeal.findFirstOrThrow({ where: { userId: 's2' } })).toMatchObject({
      reason: '[removed]',
      response: '[removed]',
    });
    expect((await admin.forumFlag.findFirstOrThrow({ where: { reporterId: 's2' } })).reason).toBe('[removed]');
    expect((await admin.deadlineExtension.findFirstOrThrow({ where: { userId: 's2' } })).reason).toBeNull();
    expect((await admin.dataRequest.findUniqueOrThrow({ where: { id: 'dr-s2' } })).details).toBeNull();

    // Storage was down: the record stays, so the daily job can find the bytes again.
    expect(await admin.storedFile.count({ where: { id: 'f-avatar' } })).toBe(1);
    expect(stored.has(avatar)).toBe(true);
    storageBroken = false;
    const { runDsarJob } = await import('../src/lib/data-requests.js');
    await runDsarJob();
    expect(await admin.storedFile.count({ where: { id: 'f-avatar' } })).toBe(0);
    expect(stored.has(avatar)).toBe(false);
    expect(stored.has(media)).toBe(true); // course material stays with the course
  });

  it('finishes a half-done erasure when the request is fulfilled again', async () => {
    await admin.user.update({ where: { id: 's3' }, data: { erasedAt: new Date() } }); // it stopped right after the lock
    await admin.forumThread.create({
      data: { id: 'th-s3', tenantId: 't-a', courseId: 'c1', authorId: 's3', title: 'my phone', body: '555' },
    });
    await admin.dataRequest.create({
      data: { id: 'dr-s3', tenantId: 't-a', requesterId: 's3', kind: 'ERASURE', dueAt: new Date(Date.now() + 20 * DAY) },
    });
    const res = await (await as('a-admin')).post('/api/v1/privacy/requests/dr-s3/fulfil').send({});
    expect(res.status).toBe(200);
    expect((await admin.forumThread.findUniqueOrThrow({ where: { id: 'th-s3' } })).body).toBe('[removed]');
  });

  it("a guardian's address does not enter the audit trail", async () => {
    const guardian = await import('../src/lib/guardian.js');
    const { hashOneTimeToken } = await import('../src/lib/one-time-token.js');
    await admin.user.update({ where: { id: 's4' }, data: { isMinor: true, guardianEmail: 'mum@home.test' } });
    await admin.guardianConsentRequest.create({
      data: {
        tenantId: 't-a',
        userId: 's4',
        guardianEmail: 'mum@home.test',
        tokenHash: hashOneTimeToken('tok-1234567890'),
        expiresAt: new Date(Date.now() + DAY),
      },
    });
    await guardian.confirmGuardianConsent('t-a.tok-1234567890', {});
    const entry = await admin.auditLog.findFirstOrThrow({ where: { action: 'GUARDIAN_CONSENT_GIVEN' } });
    expect(entry.resourceId).toBe('s4');
    expect(JSON.stringify(entry)).not.toContain('home.test');
  });
});

describe('notification e-mail', () => {
  const queue = (id: string, userId: string, over: object = {}) =>
    admin.notification.create({ data: { id, tenantId: 't-a', userId, category: 'GRADE', title: id, emailStatus: 'PENDING', ...over } });

  it('is not sent by a second process while the first is still sending', async () => {
    const { dispatchPendingEmails } = await import('../src/lib/email-dispatch.js');
    await queue('n-slow', 's1');
    let second: { sent: number } | null = null;
    onSend = async () => {
      onSend = null;
      second = await dispatchPendingEmails(); // another process ticks during the SMTP conversation
    };
    expect((await dispatchPendingEmails()).sent).toBe(1);
    expect(second).toMatchObject({ sent: 0 });
    expect(outbox).toHaveLength(1);
  });

  it('picks up a claim left by a process that died, once it is stale', async () => {
    const { dispatchPendingEmails, CLAIM_STALE_MS } = await import('../src/lib/email-dispatch.js');
    await queue('n-fresh', 's1', { emailAttempts: 1, emailClaimedAt: new Date() });
    await queue('n-dead', 's1', { emailAttempts: 1, emailClaimedAt: new Date(Date.now() - CLAIM_STALE_MS - 1000) });
    await queue('n-spent', 's1', { emailAttempts: 5, emailClaimedAt: new Date(Date.now() - CLAIM_STALE_MS - 1000) });
    expect((await dispatchPendingEmails()).sent).toBe(1);
    expect(outbox.map((m) => m.subject)).toEqual(['n-dead']);
    const status = async (id: string) => (await admin.notification.findUniqueOrThrow({ where: { id } })).emailStatus;
    expect(await status('n-fresh')).toBe('PENDING');
    expect(await status('n-spent')).toBe('FAILED');
  });

  it('held for quiet hours does not keep other mail waiting', async () => {
    const { dispatchPendingEmails } = await import('../src/lib/email-dispatch.js');
    const hour = new Date().getUTCHours();
    await admin.notificationPreference.create({
      data: { tenantId: 't-a', userId: 's1', quietStartHour: hour, quietEndHour: (hour + 2) % 24, timezone: 'UTC' },
    });
    // More held mail than a batch, and more than one page, all older than the one that can go.
    await admin.notification.createMany({
      data: Array.from({ length: 230 }, (_, i) => ({
        tenantId: 't-a',
        userId: 's1',
        category: 'GRADE',
        title: `held ${i}`,
        emailStatus: 'PENDING',
        createdAt: new Date(Date.now() - 60_000),
      })),
    });
    await queue('n-other', 'a-admin');
    expect(await dispatchPendingEmails({ batch: 2 })).toMatchObject({ sent: 1, held: 230 });
    expect(outbox.map((m) => m.subject)).toEqual(['n-other']);
  });

  it('turning e-mail off stops the digest too', async () => {
    const { runDigestJob } = await import('../src/lib/digest.js');
    const monday = new Date('2026-11-09T10:00:00Z');
    for (const [userId, emailEnabled] of [
      ['s1', false],
      ['a-admin', true],
    ] as const) {
      await admin.notificationPreference.create({ data: { tenantId: 't-a', userId, emailEnabled } });
      await admin.notification.create({
        data: { tenantId: 't-a', userId, category: 'GRADE', title: 'Graded', createdAt: new Date(monday.getTime() - DAY) },
      });
    }
    await runDigestJob(monday);
    expect(outbox.map((m) => m.to)).toContain('a-admin@x.edu');
    expect(outbox.map((m) => m.to)).not.toContain('s1@x.edu');
    expect((await admin.notificationPreference.findUniqueOrThrow({ where: { userId: 's1' } })).lastDigestAt).toBeNull();
  });
});

describe('breaches', () => {
  const breach = (id: string, over: object = {}) =>
    admin.dataBreach.create({
      data: {
        id,
        tenantId: 't-a',
        title: id,
        description: 'd',
        severity: 'HIGH',
        detectedAt: new Date(Date.now() - DAY),
        dueAt: new Date(Date.now() + 2 * DAY),
        createdById: 'a-admin',
        ...over,
      },
    });
  const notice = { audience: 'ALL_ACTIVE', consequences: 'none', safetyAdvice: 'none', contactEmail: 'p@acme.test' };

  it('two administrators pressing send at once send one notice; a partial failure is reported', async () => {
    await breach('br-1');
    const a = await as('a-admin');
    let n = 0;
    onSend = async () => {
      if (++n === 1) throw new Error('mailbox full');
    };
    const url = '/api/v1/privacy/breaches/br-1/notify-people';
    const both = await Promise.all([a.post(url).send(notice), a.post(url).send(notice)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const ok = both.find((r) => r.status === 200)!.body.data;
    expect(ok.failed).toBe(1);
    expect(ok.sent).toBe(ok.recipients - 1);
    expect(outbox).toHaveLength(ok.sent);
    const entry = await admin.auditLog.findFirstOrThrow({ where: { action: 'BREACH_PEOPLE_NOTIFIED', resourceId: 'br-1' } });
    expect(entry.diffJson).toMatchObject({ failed: 1 });
  });

  it('the summary counts the whole register whatever the filter', async () => {
    await admin.dataBreach.deleteMany();
    await breach('b-late', { dueAt: new Date(Date.now() - 1000) });
    await breach('b-open');
    await breach('b-closed', { status: 'CLOSED', closedAt: new Date() });
    const a = await as('a-admin');
    for (const [q, ids] of [
      ['', ['b-closed', 'b-late', 'b-open']],
      ['?status=CLOSED', ['b-closed']],
      ['?overdue=true', ['b-late']],
      ['?overdue=false', ['b-closed', 'b-open']],
      ['?status=CLOSED&overdue=true', []],
    ] as const) {
      const res = await a.get(`/api/v1/privacy/breaches${q}`);
      expect(res.body.data.map((b: { id: string }) => b.id).sort(), q).toEqual(ids);
      expect(res.body.summary, q).toEqual({ open: 2, overdue: 1 });
    }
  });
});

describe('retention', () => {
  it('a preview an administrator runs does not put off the daily run', async () => {
    const { runRetentionJob } = await import('../src/lib/retention.js');
    await admin.retentionPolicy.create({ data: { tenantId: 't-a', enabled: true, dryRun: false, notificationsDays: 60 } });
    await admin.notification.create({
      data: { tenantId: 't-a', userId: 's1', category: 'SYSTEM', title: 'old', createdAt: new Date(Date.now() - 100 * DAY) },
    });
    const a = await as('a-admin');
    const preview = await a.post('/api/v1/privacy/retention/run').send({ dryRun: true });
    expect(preview.body.data).toMatchObject({ dryRun: true, counts: { notifications: 1 } });

    expect(await runRetentionJob()).toEqual({ organisations: 1, removed: 1 });
    // Another preview straight after does not make the job run twice in a day either.
    await a.post('/api/v1/privacy/retention/run').send({ dryRun: true });
    expect(await runRetentionJob()).toEqual({ organisations: 0, removed: 0 });
    const view = (await a.get('/api/v1/privacy/retention')).body.data;
    expect(Object.keys(view.lastRun).sort()).toEqual(['at', 'counts', 'dryRun', 'remaining']);
  });
});

describe('administration', () => {
  it("the grievance officer form reads the administrator's own organisation, whatever the address", async () => {
    await admin.tenant.update({ where: { id: 't-b' }, data: { grievanceName: 'Bela', grievanceEmail: 'g@beta.edu', grievanceSlaDays: 9 } });
    const url = '/api/v1/privacy/grievance-officer/settings';
    const res = await (await as('b-admin', 'beta')).get(url).set('x-tenant-id', 'acme');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      organisation: 'Beta College',
      officer: { name: 'Bela', email: 'g@beta.edu', phone: null, address: null },
      responseDays: 9,
    });
    expect((await (await as('s1')).get(url)).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
  });

  it('accepts a name as long as creation does', async () => {
    const a = await as('a-admin');
    expect((await a.patch('/api/v1/admin/tenant').send({ name: 'x'.repeat(120) })).status).toBe(200);
    expect((await a.patch('/api/v1/admin/tenant').send({ name: 'x'.repeat(121) })).status).toBe(400);
  });

  it('says so when the audit export is cut off', async () => {
    const { exportLimit } = await import('../src/routes/admin.routes.js');
    const a = await as('a-admin');
    const url = '/api/v1/admin/audit-logs/export.csv?action=CUT';
    await admin.auditLog.createMany({ data: Array.from({ length: 3 }, () => ({ tenantId: 't-a', action: 'CUT', resourceType: 'X' })) });
    const full = exportLimit.max;
    try {
      exportLimit.max = 3;
      expect((await a.get(url)).headers['x-export-truncated']).toBeUndefined();
      exportLimit.max = 2;
      const cut = await a.get(url);
      expect(cut.headers['x-export-truncated']).toBe('true');
      expect(cut.headers['access-control-expose-headers']).toContain('X-Export-Truncated');
      expect(cut.text.trim().split('\n')).toHaveLength(3); // the header and two rows
    } finally {
      exportLimit.max = full;
    }
  });
});
