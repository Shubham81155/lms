import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { runWithTenant } from '@enterprise-lms/database';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Regressions found by the December 2026 review, against a real PostgreSQL: exam integrity, stale course grades,
// category renames, the seat quota, directory syncs, single sign-on as a super administrator, and course lists.

const PASSWORD = 'CorrectHorse1!';
const DAY = 86_400_000;
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;

const SCIM_TOKEN = 'scim-test-token-0123456789';

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-h', slug: 'harvard', name: 'harvard', tier: 'ENTERPRISE' } });
  const user = (id: string, role: GlobalRole) =>
    admin.user.create({
      data: {
        id,
        tenantId: 't-h',
        email: `${id}@x.edu`,
        firstName: id,
        lastName: 'L',
        role,
        passwordHash: bcrypt.hashSync(PASSWORD, 4),
        emailVerified: true,
      },
    });
  await user('boss', 'SUPER_ADMIN');
  await user('admin', 'TENANT_ADMIN');
  await user('teacher', 'INSTRUCTOR');
  for (const s of ['s1', 's2']) await user(s, 'STUDENT');
  for (const c of ['c1', 'c2'])
    await admin.course.create({ data: { id: c, tenantId: 't-h', code: c.toUpperCase(), title: `Course ${c}`, status: 'PUBLISHED' } });
  await admin.courseInstructor.create({ data: { courseId: 'c1', userId: 'teacher', isPrimary: true } });
  for (const s of ['s1', 's2'])
    await admin.enrollment.create({ data: { tenantId: 't-h', courseId: 'c1', userId: s, status: 'IN_PROGRESS' } });
  await admin.scimToken.create({
    data: { tenantId: 't-h', label: 'test', tokenHash: createHash('sha256').update(SCIM_TOKEN).digest('hex') },
  });

  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

async function as(who: string) {
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', 'harvard')
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login as ${who}`).toBe(200);
  return agent;
}

const quiz = (id: string, extra: object = {}, type: 'MULTIPLE_CHOICE' | 'ESSAY' = 'MULTIPLE_CHOICE') =>
  admin.quiz.create({
    data: {
      id,
      tenantId: 't-h',
      courseId: 'c1',
      title: id,
      ...extra,
      questions: {
        create: {
          id: `${id}-q`,
          questionText: 'Secret question?',
          questionType: type,
          points: 10,
          explanation: 'Because.',
          ...(type === 'ESSAY'
            ? {}
            : {
                optionsJson: [
                  { id: 'yes', text: 'Yes', isCorrect: true },
                  { id: 'no', text: 'No', isCorrect: false },
                ],
              }),
        },
      },
    },
  });
const answer = (id: string, v: string) => ({ answers: { [`${id}-q`]: v } });

describe('exams', () => {
  it('counts down to the time limit itself, and still accepts answers sent when it runs out', async () => {
    await quiz('timed', { timeLimitMins: 10 });
    const s1 = await as('s1');
    const start = (await s1.post('/api/v1/quizzes/timed/start')).body.data;
    expect(new Date(start.expiresAt).getTime() - new Date(start.startedAt).getTime()).toBe(10 * 60_000);
    expect(Math.abs(new Date(start.serverTime).getTime() - Date.now())).toBeLessThan(5000);

    // Two seconds after the countdown reached zero.
    await admin.quizSubmission.update({
      where: { id: start.submissionId },
      data: { startedAt: new Date(Date.now() - 10 * 60_000 - 2000) },
    });
    const res = await s1.post('/api/v1/quizzes/timed/submit').send(answer('timed', 'yes'));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.score).toBe(10);
  });

  it('hides the questions of a timed quiz until the clock runs, and offers the open attempt again', async () => {
    await quiz('hidden', { timeLimitMins: 10, maxAttempts: 1 });
    const s1 = await as('s1');
    const before = await s1.get('/api/v1/quizzes/hidden');
    expect(before.body.data).toMatchObject({ questions: [], questionCount: 1, hasOpenAttempt: false, attemptsRemaining: 1 });
    expect(JSON.stringify(before.body)).not.toContain('Secret');

    await s1.post('/api/v1/quizzes/hidden/start');
    const during = (await s1.get('/api/v1/quizzes/hidden')).body.data;
    expect(during).toMatchObject({ hasOpenAttempt: true, attemptsRemaining: 0 });
    expect(during.questions).toHaveLength(1);
    // Staff always see the paper.
    expect((await (await as('teacher')).get('/api/v1/quizzes/hidden')).body.data.questions).toHaveLength(1);
  });

  it('gives each attempt its own question order, which stays the same when the attempt is continued', async () => {
    await quiz('mixed', { timeLimitMins: 10, maxAttempts: 1 });
    await admin.quizQuestion.createMany({
      data: Array.from({ length: 11 }, (_, i) => ({
        id: `mixed-${i}`,
        quizId: 'mixed',
        questionText: `Q${i}`,
        questionType: 'ESSAY' as const,
        orderIndex: i + 1,
      })),
    });
    const order = async (agent: Awaited<ReturnType<typeof as>>) =>
      (await agent.get('/api/v1/quizzes/mixed')).body.data.questions.map((q: { id: string }) => q.id);
    const [s1, s2] = [await as('s1'), await as('s2')];
    for (const s of [s1, s2]) await s.post('/api/v1/quizzes/mixed/start');
    const first = await order(s1);
    expect(first).toHaveLength(12);
    for (let i = 0; i < 3; i++) expect(await order(s1)).toEqual(first);
    // Twelve questions: two attempts sharing an order by chance is one in 479 million.
    expect(await order(s2)).not.toEqual(first);
    expect([...(await order(s2))].sort()).toEqual([...first].sort());

    await admin.quiz.update({ where: { id: 'mixed' }, data: { randomizeQuestions: false } });
    expect((await order(s1)).slice(0, 3)).toEqual(['mixed-q', 'mixed-0', 'mixed-1']);
  });

  it('hides the questions before the quiz opens', async () => {
    await quiz('tomorrow', { availableFrom: new Date(Date.now() + DAY) });
    const s1 = await as('s1');
    expect((await s1.get('/api/v1/quizzes/tomorrow')).body.data.questions).toEqual([]);
    await admin.quiz.update({ where: { id: 'tomorrow' }, data: { availableFrom: new Date(Date.now() - 1000) } });
    expect((await s1.get('/api/v1/quizzes/tomorrow')).body.data.questions).toHaveLength(1);
  });

  it('does not reveal the answers while the last attempt is under way', async () => {
    await quiz('reveal', { reviewPolicy: 'ANSWERS', maxAttempts: 2 });
    const s1 = await as('s1');
    const first = (await s1.post('/api/v1/quizzes/reveal/submit').send(answer('reveal', 'no'))).body.data.submissionId;
    await s1.post('/api/v1/quizzes/reveal/start');
    const review = () => s1.get(`/api/v1/quizzes/reveal/submissions/${first}/review`);
    const during = await review();
    expect(during.body.data.answersRevealed).toBe(false);
    expect(during.body.data.questions[0].correctOptionIds).toBeUndefined();
    // Nor because the quiz closed meanwhile: the attempt may still be submitted.
    await admin.quiz.update({ where: { id: 'reveal' }, data: { dueAt: new Date(Date.now() - 1000) } });
    expect((await review()).body.data.answersRevealed).toBe(false);
    await s1.post('/api/v1/quizzes/reveal/submit').send(answer('reveal', 'yes'));
    expect((await review()).body.data.answersRevealed).toBe(true);
  });
});

describe('course grades', () => {
  const courseGrade = (status: string) =>
    admin.courseGrade.upsert({
      where: { courseId_userId: { courseId: 'c1', userId: 's2' } },
      create: { tenantId: 't-h', courseId: 'c1', userId: 's2', rawPercent: 50, curvedPercent: 50, letter: 'F', breakdownJson: {}, status },
      update: { status },
    });
  const status = async () =>
    (await admin.courseGrade.findUniqueOrThrow({ where: { courseId_userId: { courseId: 'c1', userId: 's2' } } })).status;

  it('go back to draft when an essay is graded differently, whether approved or waiting', async () => {
    await quiz('essay', {}, 'ESSAY');
    const sub = (await (await as('s2')).post('/api/v1/quizzes/essay/submit').send(answer('essay', 'text'))).body.data.submissionId;
    const t = await as('teacher');
    const grade = (n: number) => t.patch(`/api/v1/quizzes/essay/submissions/${sub}/grade`).send({ grades: { 'essay-q': n } });
    await courseGrade('SUBMITTED');
    expect((await grade(5)).status).toBe(200);
    expect(await status()).toBe('DRAFT');
    await courseGrade('APPROVED');
    await grade(5); // the same points change nothing
    expect(await status()).toBe('APPROVED');
    await grade(9);
    expect(await status()).toBe('DRAFT');
  });

  it('go back to draft when an assignment is graded while they wait for approval', async () => {
    await admin.assignment.create({
      data: { id: 'a1', tenantId: 't-h', courseId: 'c1', title: 'Essay', instructions: 'Write', maxPoints: 10 },
    });
    const s2 = await as('s2');
    const sub = (await s2.post('/api/v1/assignments/a1/submit').send({ submissionText: 'mine' })).body.data.id;
    await courseGrade('SUBMITTED');
    const res = await (await as('teacher')).patch(`/api/v1/assignments/a1/submissions/${sub}/grade`).send({ grade: 7 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await status()).toBe('DRAFT');
    // Graded work cannot be replaced.
    expect((await s2.post('/api/v1/assignments/a1/submit').send({ submissionText: 'other' })).status).toBe(409);
  });
});

describe('grade categories', () => {
  it('keep their work when renamed or swapped', async () => {
    const t = await as('teacher');
    const put = (categories: object[]) => t.put('/api/v1/courses/c1/gradebook/categories').send({ categories });
    const [exams, homework] = (
      await put([
        { name: 'Exams', weightPercent: 60 },
        { name: 'Homework', weightPercent: 40 },
      ])
    ).body.data;
    await quiz('in-exams', { gradeCategoryId: exams.id });
    const category = async () => (await admin.quiz.findUniqueOrThrow({ where: { id: 'in-exams' } })).gradeCategoryId;

    const renamed = await put([
      { id: exams.id, name: 'Examinations', weightPercent: 60 },
      { id: homework.id, name: 'Homework', weightPercent: 40 },
    ]);
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.map((c: { id: string; name: string }) => [c.id, c.name])).toEqual([
      [exams.id, 'Examinations'],
      [homework.id, 'Homework'],
    ]);
    expect(await category()).toBe(exams.id);

    const swapped = await put([
      { id: exams.id, name: 'Homework', weightPercent: 60 },
      { id: homework.id, name: 'Examinations', weightPercent: 40 },
    ]);
    expect(swapped.status).toBe(200);
    expect(await category()).toBe(exams.id);
    expect(
      (
        await put([
          { id: exams.id, name: 'A', weightPercent: 60 },
          { id: exams.id, name: 'B', weightPercent: 40 },
        ])
      ).status
    ).toBe(400);
  });
});

describe('seats and the directory', () => {
  const scim = (method: 'put' | 'patch', id: string, body: object) =>
    request(app)
      [method](`/api/v1/scim/v2/Users/${id}`)
      .set('authorization', `Bearer ${SCIM_TOKEN}`)
      .set('content-type', 'application/scim+json')
      .send(JSON.stringify(body));
  const s2 = () => admin.user.findUniqueOrThrow({ where: { id: 's2' } });

  it('a profile sync that repeats active: true keeps the person signed in', async () => {
    const agent = await as('s2');
    const { tokenVersion } = await s2();
    const put = await scim('put', 's2', { userName: 's2@x.edu', name: { givenName: 'New' }, active: true });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await scim('patch', 's2', { Operations: [{ op: 'replace', path: 'active', value: true }] })).status).toBe(200);
    expect(await s2()).toMatchObject({ firstName: 'New', status: 'ACTIVE', tokenVersion });
    expect((await agent.get('/api/v1/auth/me')).status).toBe(200);
  });

  it('reactivating an account needs a free seat, by an administrator or the directory', async () => {
    const a = await as('admin');
    expect((await scim('put', 's2', { userName: 's2@x.edu', active: false })).status).toBe(200);
    expect((await s2()).status).toBe('SUSPENDED');
    const used = await admin.user.count({ where: { tenantId: 't-h', status: { in: ['ACTIVE', 'INVITED'] } } });
    await admin.tenant.update({ where: { id: 't-h' }, data: { seatQuota: used } });
    expect((await a.patch('/api/v1/users/s2').send({ status: 'ACTIVE' })).body.code).toBe('SEAT_LIMIT_REACHED');
    expect((await scim('put', 's2', { userName: 's2@x.edu', active: true })).status).toBe(409);
    expect((await s2()).status).toBe('SUSPENDED');
    await admin.tenant.update({ where: { id: 't-h' }, data: { seatQuota: used + 1 } });
    expect((await a.patch('/api/v1/users/s2').send({ status: 'ACTIVE' })).status).toBe(200);
    await admin.tenant.update({ where: { id: 't-h' }, data: { seatQuota: null } });
  });
});

describe('single sign-on', () => {
  it('never signs anyone in as a super administrator, whose organisation admin chose the provider', async () => {
    const { resolveSsoUser } = await import('../src/lib/sso-user.js');
    const sign = (email: string) =>
      runWithTenant('t-h', () =>
        resolveSsoUser({
          tenantId: 't-h',
          provider: 'SAML',
          issuer: 'https://idp.example',
          subject: null,
          email,
          emailTrusted: true,
          allowedDomains: [],
        })
      );
    expect(await sign('boss@x.edu')).toMatchObject({ ok: false });
    expect(await sign('s1@x.edu')).toMatchObject({ ok: true, user: { id: 's1' } });
  });
});

describe('course list', () => {
  it('mine=true gives only the courses the caller teaches', async () => {
    const t = await as('teacher');
    const codes = async (q: string) => (await t.get(`/api/v1/courses${q}`)).body.data.map((c: { code: string }) => c.code).sort();
    expect(await codes('')).toEqual(['C1', 'C2']);
    expect(await codes('?mine=true')).toEqual(['C1']);
  });
});
