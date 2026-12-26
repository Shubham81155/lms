import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { PrismaClient, type GlobalRole, type CourseStatus } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Grades, certificates and courses: who may record a final grade, certificates following the result, no completion
// from editing a course, extensions, the plan's course limit, learning records and the to-do list.

const PASSWORD = 'CorrectHorse1!';
const T = 't-g';
const DAY = 86_400_000;
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let appUrl: string;

const course = async (id: string, status: CourseStatus = 'PUBLISHED', lessons = 0) => {
  await admin.course.create({ data: { id, tenantId: T, code: id.toUpperCase(), title: `Title ${id}`, status, passingGradePercent: 70 } });
  await admin.courseInstructor.createMany({
    data: [
      { courseId: id, userId: 'teacher', isPrimary: true },
      { courseId: id, userId: 'ta', isPrimary: false },
    ],
  });
  if (lessons)
    await admin.module.create({
      data: {
        id: `${id}-m`,
        courseId: id,
        title: 'Week 1',
        lessons: { create: Array.from({ length: lessons }, (_, i) => ({ id: `${id}-l${i + 1}`, title: `L${i + 1}`, orderIndex: i })) },
      },
    });
};
const enrol = (courseId: string, userId: string) =>
  admin.enrollment.create({ data: { id: `${courseId}-${userId}`, tenantId: T, courseId, userId, status: 'IN_PROGRESS' } });
const finished = (courseId: string, userId: string, ...lessons: string[]) =>
  admin.lessonProgress.createMany({ data: lessons.map((l) => ({ tenantId: T, courseId, userId, lessonId: `${courseId}-${l}` })) });
const enrolment = (id: string) => admin.enrollment.findUniqueOrThrow({ where: { id }, include: { certificate: true } });
const submitGrade = (courseId: string, userId: string, percent: number) => {
  const data = {
    rawPercent: percent,
    curvedPercent: percent,
    letter: 'X',
    breakdownJson: {},
    status: 'SUBMITTED',
    submittedById: 'teacher',
  };
  return admin.courseGrade.upsert({
    where: { courseId_userId: { courseId, userId } },
    create: { tenantId: T, courseId, userId, ...data },
    update: data,
  });
};

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: T, slug: 'grades', name: 'Grades' } });
  const hash = bcrypt.hashSync(PASSWORD, 4);
  const people: [string, GlobalRole][] = [
    ['teacher', 'INSTRUCTOR'],
    ['ta', 'TEACHING_ASSISTANT'],
    ['other', 'INSTRUCTOR'],
    ['dean', 'TENANT_ADMIN'],
    ['s1', 'STUDENT'],
    ['s2', 'STUDENT'],
    ['kid', 'STUDENT'],
  ];
  for (const [id, role] of people)
    await admin.user.create({
      data: {
        id,
        tenantId: T,
        email: `${id}@x.edu`,
        firstName: id,
        lastName: 'L',
        role,
        passwordHash: hash,
        emailVerified: true,
        isMinor: id === 'kid',
      },
    });
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  appUrl = (await import('../src/config.js')).config.APP_URL;
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
}, 60_000);

const agents = new Map<string, ReturnType<typeof request.agent>>();
async function as(who: string) {
  const known = agents.get(who);
  if (known) return known;
  const agent = request.agent(app);
  const res = await agent
    .post('/api/v1/auth/login')
    .set('x-tenant-id', 'grades')
    .send({ email: `${who}@x.edu`, password: PASSWORD });
  expect(res.status, `login as ${who}`).toBe(200);
  agents.set(who, agent);
  return agent;
}
const patch = async (who: string, id: string, body: object) => (await as(who)).patch(`/api/v1/enrollments/${id}/progress`).send(body);
const verify = (number: string) => request(app).get(`/api/v1/certificates/verify/${number}?tenant=grades`);

describe('recording a final grade', () => {
  beforeAll(async () => {
    await course('book', 'PUBLISHED', 1);
    await admin.gradeCategory.create({ data: { tenantId: T, courseId: 'book', name: 'Exams', weightPercent: 100 } });
    await enrol('book', 's1');
    await enrol('book', 's2');
    await course('plain');
    await enrol('plain', 's1');
  });

  it('is not for teaching assistants', async () => {
    expect((await patch('ta', 'plain-s1', { progressPercent: 100, finalGrade: 95 })).status).toBe(403);
    expect((await patch('ta', 'plain-s1', { progressPercent: 50 })).status).toBe(403);
    expect(await enrolment('plain-s1')).toMatchObject({ status: 'IN_PROGRESS', finalGrade: null, certificate: null });
  });

  it('cannot bypass the approval of a gradebook', async () => {
    for (const body of [{ progressPercent: 100, finalGrade: 95 }, { progressPercent: 50, finalGrade: 95 }, { progressPercent: 100 }]) {
      const res = await patch('teacher', 'book-s1', body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('GRADE_NEEDS_APPROVAL');
    }
    expect(await enrolment('book-s1')).toMatchObject({ status: 'IN_PROGRESS', finalGrade: null, certificate: null });
  });

  it('uses the approved grade when staff complete the course', async () => {
    await submitGrade('book', 's1', 81);
    expect((await (await as('dean')).post('/api/v1/courses/book/gradebook/approve')).body.data).toEqual({ approved: 1, completed: 0 });
    const res = await patch('teacher', 'book-s1', { progressPercent: 100 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'COMPLETED', finalGrade: 81 });
    expect(res.body.data.certificate).not.toHaveProperty('revokedAt');
  });

  it('withdraws the completion and certificate when the corrected grade fails, and restores them when it passes', async () => {
    const number = (await enrolment('book-s1')).certificate!.certificateNumber;
    expect((await verify(number)).body).toMatchObject({ valid: true, revoked: false });
    const dean = await as('dean');

    await submitGrade('book', 's1', 40);
    expect((await dean.post('/api/v1/courses/book/gradebook/approve')).body.data).toEqual({ approved: 1, completed: 0 });
    expect(await enrolment('book-s1')).toMatchObject({ status: 'FAILED', finalGrade: 40 });
    expect((await verify(number)).body).toMatchObject({ valid: false, revoked: true });

    await submitGrade('book', 's1', 75);
    expect((await dean.post('/api/v1/courses/book/gradebook/approve')).body.data).toEqual({ approved: 1, completed: 1 });
    const again = await enrolment('book-s1');
    expect(again).toMatchObject({ status: 'COMPLETED', finalGrade: 75 });
    expect(again.certificate).toMatchObject({ certificateNumber: number, revokedAt: null });
  });
});

describe('certificates follow the result', () => {
  it('is revoked when staff fail or reopen the learner, and hidden from their list', async () => {
    const done = await patch('teacher', 'plain-s1', { progressPercent: 100, finalGrade: 90 });
    const number = done.body.data.certificate.certificateNumber;
    const mine = async () =>
      (await (await as('s1')).get('/api/v1/enrollments?courseId=plain&userId=s1')).body.data.find(
        (e: { id: string }) => e.id === 'plain-s1'
      ).certificate;
    expect((await mine()).certificateNumber).toBe(number);

    expect((await patch('teacher', 'plain-s1', { progressPercent: 100, finalGrade: 20 })).body.data).toMatchObject({
      status: 'FAILED',
      certificate: null,
    });
    expect((await verify(number)).body).toMatchObject({ valid: false, revoked: true });
    expect(await mine()).toBeNull();

    expect((await patch('teacher', 'plain-s1', { progressPercent: 100, finalGrade: 90 })).body.data.certificate.certificateNumber).toBe(
      number
    );
    expect((await verify(number)).body.valid).toBe(true);
    expect((await patch('teacher', 'plain-s1', { progressPercent: 60 })).body.data).toMatchObject({
      status: 'IN_PROGRESS',
      certificate: null,
    });
    expect((await verify(number)).body.valid).toBe(false);
  });
});

describe('editing a course', () => {
  it('never completes learners; they complete when they next open it', async () => {
    await course('edit', 'PUBLISHED', 3);
    for (const s of ['s1', 's2']) {
      await enrol('edit', s);
      await finished('edit', s, 'l1', 'l2');
    }
    expect((await (await as('teacher')).delete('/api/v1/courses/edit/lessons/edit-l3')).status).toBe(200);
    for (const s of ['s1', 's2'])
      expect(await enrolment(`edit-${s}`)).toMatchObject({ status: 'IN_PROGRESS', progressPercent: 100, certificate: null });

    // The instructor adds the replacement: progress goes back down, nothing was certified.
    await (await as('teacher')).post('/api/v1/courses/edit/modules/edit-m/lessons').send({ title: 'New L3' });
    expect((await enrolment('edit-s2')).progressPercent).toBe(67);
    const l = await admin.lesson.findFirstOrThrow({ where: { title: 'New L3' } });
    await (await as('teacher')).delete(`/api/v1/courses/edit/lessons/${l.id}`);

    expect((await (await as('s1')).get('/api/v1/courses/edit/progress')).body.data.progressPercent).toBe(100);
    const e = await enrolment('edit-s1');
    expect(e.status).toBe('COMPLETED');
    expect(e.certificate).not.toBeNull();
    expect((await enrolment('edit-s2')).status).toBe('IN_PROGRESS');
  });

  it('sends the completion notice once when two last lessons finish together', async () => {
    await course('race', 'PUBLISHED', 2);
    await enrol('race', 's1');
    const s1 = await as('s1');
    await Promise.all(['l1', 'l2'].map((x) => s1.post(`/api/v1/courses/race/lessons/race-${x}/complete`).send({})));
    expect((await enrolment('race-s1')).status).toBe('COMPLETED');
    expect(await admin.notification.count({ where: { userId: 's1', title: 'You completed Title race' } })).toBe(1);
  });

  /** Holds `lock`, lets `send` run until it waits for it, records `status` on the enrollment, then lets go. */
  const overtake = async (id: string, status: 'COMPLETED' | 'DROPPED', lock: string, send: () => Promise<request.Response>) => {
    let response!: Promise<request.Response>;
    await admin.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(lock);
        response = send();
        await vi.waitFor(
          async () => {
            const [row] = await admin.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE NOT granted`;
            expect(Number(row.n)).toBeGreaterThan(0);
          },
          { timeout: 10_000, interval: 25 }
        );
        await tx.enrollment.update({ where: { id }, data: { status } });
      },
      { timeout: 20_000 }
    );
    return response;
  };

  it.each(['COMPLETED', 'DROPPED'] as const)('finishing a lesson does not undo a result recorded meanwhile (%s)', async (status) => {
    const id = `late-${status.toLowerCase()}`;
    await course(id, 'PUBLISHED', 2);
    await enrol(id, 's1');
    await finished(id, 's1', 'l1');
    const s1 = await as('s1');
    // Finishing a lesson reads the enrollment, then writes LessonProgress: the lock stops it in between.
    await overtake(`${id}-s1`, status, 'LOCK TABLE "LessonProgress" IN EXCLUSIVE MODE', async () =>
      s1.post(`/api/v1/courses/${id}/lessons/${id}-l2/complete`).send({})
    );
    expect((await enrolment(`${id}-s1`)).status).toBe(status);
    expect(await admin.notification.count({ where: { userId: 's1', title: `You completed Title ${id}` } })).toBe(0);
  });

  it('a learner reporting progress does not undo a completion recorded meanwhile', async () => {
    await course('report', 'PUBLISHED', 2);
    await enrol('report', 's1');
    const s1 = await as('s1');
    const res = await overtake('report-s1', 'COMPLETED', `SELECT id FROM "Enrollment" WHERE id = 'report-s1' FOR UPDATE`, async () =>
      s1.patch('/api/v1/enrollments/report-s1/progress').send({ progressPercent: 50 })
    );
    expect(res.status).toBe(409);
    expect((await enrolment('report-s1')).status).toBe('COMPLETED');
  });
});

describe('extensions', () => {
  it('need a due date to extend, and a leftover one sets no deadline', async () => {
    await course('dates');
    await enrol('dates', 's1');
    await admin.quiz.create({ data: { id: 'q-undated', tenantId: T, courseId: 'dates', title: 'Undated' } });
    const body = { itemType: 'QUIZ', itemId: 'q-undated', userId: 's1', dueAt: new Date(Date.now() + DAY).toISOString() };
    const res = await (await as('teacher')).put('/api/v1/extensions').send(body);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('EXTENSION_NO_DUE_DATE');

    const { assertQuizOpen, personalDue } = await import('../src/lib/deadlines.js');
    const past = new Date(Date.now() - DAY);
    expect(personalDue(null, past)).toBeNull();
    expect(() => assertQuizOpen({ availableFrom: null, dueAt: null }, past)).not.toThrow();
  });

  it('still move the last day for late work when there is no due date', async () => {
    await admin.assignment.create({
      data: {
        id: 'a-cutoff',
        tenantId: T,
        courseId: 'dates',
        title: 'Cutoff',
        instructions: 'x',
        acceptLateUntil: new Date(Date.now() + DAY),
      },
    });
    const body = { itemType: 'ASSIGNMENT', itemId: 'a-cutoff', userId: 's1', dueAt: new Date(Date.now() + 3 * DAY).toISOString() };
    expect((await (await as('teacher')).put('/api/v1/extensions').send(body)).status).toBe(200);
  });
});

describe('the course limit of the plan', () => {
  it('applies when a course leaves the archive, and archiving ends a review', async () => {
    await course('old', 'DRAFT');
    await admin.course.update({ where: { id: 'old' }, data: { reviewStatus: 'PENDING', reviewNote: 'please' } });
    const dean = await as('dean');
    expect((await dean.delete('/api/v1/courses/old')).status).toBe(200);
    expect(await admin.course.findUnique({ where: { id: 'old' } })).toMatchObject({ status: 'ARCHIVED', reviewStatus: null });
    expect((await dean.post('/api/v1/courses/old/review/approve')).status).toBe(409);

    const used = await admin.course.count({ where: { tenantId: T, status: { not: 'ARCHIVED' } } });
    const plan = await admin.plan.findFirstOrThrow();
    const before = plan.courseLimit;
    await admin.plan.update({ where: { id: plan.id }, data: { courseLimit: used } });
    await admin.subscription.create({ data: { tenantId: T, planId: plan.id, interval: 'MONTH', seats: 50, status: 'ACTIVE' } });
    expect((await dean.put('/api/v1/courses/old').send({ status: 'DRAFT' })).status).toBe(402);
    // One approved while archived (submitted before archiving cleared reviews) is held to it too.
    await admin.course.update({ where: { id: 'old' }, data: { reviewStatus: 'PENDING' } });
    expect((await dean.post('/api/v1/courses/old/review/approve')).status).toBe(402);

    await admin.plan.update({ where: { id: plan.id }, data: { courseLimit: used + 1 } });
    expect((await dean.put('/api/v1/courses/old').send({ status: 'DRAFT' })).status).toBe(200);
    await admin.plan.update({ where: { id: plan.id }, data: { courseLimit: before } });
    await admin.subscription.deleteMany({ where: { tenantId: T } });
  });
});

describe('learning records', () => {
  const stmt = (who: string, object: string) => ({
    actor: { mbox: `mailto:${who}@x.edu` },
    verb: { id: 'http://adlnet.gov/expapi/verbs/completed' },
    object: { id: object },
  });

  it('shows instructors only what happened in their own courses', async () => {
    await admin.course.create({ data: { id: 'theirs', tenantId: T, code: 'THEIRS', title: 'Theirs', status: 'DRAFT' } });
    await admin.courseInstructor.create({ data: { courseId: 'theirs', userId: 'other', isPrimary: true } });
    await enrol('theirs', 's1');
    const s1 = await as('s1');
    await s1.post('/api/v1/xapi/statements').send(stmt('s1', `${appUrl}/xapi/courses/theirs`));
    const seen = (await (await as('other')).get('/api/v1/analytics/xapi/stream?actorEmail=s1@x.edu&limit=100')).body.statements;
    expect(seen.map((s: { object: { id: string } }) => s.object.id)).toEqual([`${appUrl}/xapi/courses/theirs`]);
  });

  it('counts only their own learners as active this week', async () => {
    await (await as('s2')).post('/api/v1/xapi/statements').send(stmt('s2', 'https://x.example/a'));
    const active = async (who: string) => (await (await as(who)).get('/api/v1/analytics/cohort')).body.metrics.activeThisWeek;
    expect(await active('other')).toBe(1);
    expect(await active('dean')).toBe(2);
  });

  it('refuses statements about a minor whose guardian has not consented', async () => {
    const kid = await as('kid');
    expect((await kid.post('/api/v1/xapi/statements').send(stmt('kid', 'https://x.example/a'))).status).toBe(403);
    expect(
      (
        await (
          await as('dean')
        )
          .post('/api/v1/xapi/statements')
          .send([stmt('s1', 'https://x.example/b'), stmt('kid', 'https://x.example/b')])
      ).status
    ).toBe(403);
    expect(await admin.xapiStatement.count({ where: { OR: [{ actorUserId: 'kid' }, { objectId: 'https://x.example/b' }] } })).toBe(0);
    await admin.user.update({ where: { id: 'kid' }, data: { guardianConsentAt: new Date() } });
    expect((await kid.post('/api/v1/xapi/statements').send(stmt('kid', 'https://x.example/a'))).status).toBe(201);
  });
});

describe('cohort analytics', () => {
  it('adds up graded answers per question and Bloom level, leaving out what waits for a grader', async () => {
    await course('stats');
    await admin.quiz.create({
      data: {
        id: 'q-stats',
        tenantId: T,
        courseId: 'stats',
        title: 'Stats',
        questions: {
          create: [
            { id: 'st-1', questionText: 'One', bloomLevel: 'APPLY' },
            { id: 'st-2', questionText: 'Two', questionType: 'ESSAY', bloomLevel: 'CREATE' },
          ],
        },
      },
    });
    const attempt = (userId: string, awardedPoints: number) =>
      admin.quizSubmission.create({
        data: {
          quizId: 'q-stats',
          userId,
          maxScore: 2,
          submittedAt: new Date(),
          answersJson: {
            grading: { 'st-1': { awardedPoints, maxPoints: 1 }, 'st-2': { awardedPoints: 0, maxPoints: 1, needsManualGrading: true } },
          },
        },
      });
    await attempt('s1', 1);
    await attempt('s2', 0);
    await admin.quizSubmission.create({
      data: { quizId: 'q-stats', userId: 'kid', maxScore: 2, submittedAt: new Date(), answersJson: {} },
    });
    const body = (await (await as('teacher')).get('/api/v1/analytics/cohort')).body;
    expect(body.itemAnalysis).toHaveLength(1);
    expect(body.itemAnalysis[0]).toMatchObject({ questionId: 'st-1', attempts: 2, averageScorePercent: 50 });
    expect(body.bloomsMastery).toEqual([{ level: 'APPLY', score: 50 }]);
  });
});

describe('what a learner sees', () => {
  it('leaves draft courses out of the grades page', async () => {
    const codes = (await (await as('s1')).get('/api/v1/enrollments/grades')).body.data.map(
      (g: { course: { code: string } }) => g.course.code
    );
    expect(codes).toContain('PLAIN');
    expect(codes).not.toContain('THEIRS'); // a draft
  });

  it('keeps a quiz due today on the to-do list behind a pile of submitted work', async () => {
    await course('todo');
    await enrol('todo', 's2');
    const due = (h: number) => new Date(Date.now() + h * 3_600_000);
    for (let i = 0; i < 21; i++)
      await admin.assignment.create({
        data: {
          tenantId: T,
          courseId: 'todo',
          title: `Done ${i}`,
          instructions: 'x',
          dueDate: due(1),
          submissions: { create: { userId: 's2', submissionText: 'x' } },
        },
      });
    await admin.assignment.create({ data: { tenantId: T, courseId: 'todo', title: 'Later', instructions: 'x', dueDate: due(48) } });
    await admin.quiz.create({
      data: { tenantId: T, courseId: 'todo', title: 'Today', dueAt: due(5), questions: { create: { questionText: 'Q' } } },
    });
    const items = (await (await as('s2')).get('/api/v1/enrollments/todo')).body.data;
    expect(items).toHaveLength(20);
    expect(items.slice(0, 2).map((i: { title: string }) => i.title)).toEqual(['Today', 'Later']);
  });

  it('cannot find out whether an address has an account', async () => {
    const s1 = await as('s1');
    const known = await s1.post('/api/v1/enrollments').send({ courseId: 'plain', email: 's2@x.edu' });
    const unknown = await s1.post('/api/v1/enrollments').send({ courseId: 'plain', email: 'nobody@x.edu' });
    expect([known.status, unknown.status]).toEqual([403, 403]);
    expect(unknown.body.error).toBe(known.body.error);
    expect((await (await as('teacher')).post('/api/v1/enrollments').send({ courseId: 'plain', email: 'nobody@x.edu' })).status).toBe(404);
    expect((await (await as('teacher')).post('/api/v1/enrollments').send({ courseId: 'plain', email: 's2@x.edu' })).status).toBe(201);
  });
});

describe('small rules', () => {
  it('clears the options of a question when asked to', async () => {
    const teacher = await as('teacher');
    const made = await teacher.post('/api/v1/question-bank').send({
      questionText: 'Pick',
      questionType: 'MULTIPLE_CHOICE',
      optionsJson: [
        { text: 'a', isCorrect: true },
        { text: 'b', isCorrect: false },
      ],
    });
    expect(made.status).toBe(201);
    const id = made.body.data.id;
    const res = await teacher.patch(`/api/v1/question-bank/${id}`).send({ questionType: 'ESSAY', optionsJson: null });
    expect(res.status).toBe(200);
    expect(res.body.data.optionsJson).toBeNull();
  });

  it('passes a learner who scores exactly the pass mark', async () => {
    const { hasPassed } = await import('../src/lib/grading.js');
    for (let mark = 1; mark <= 100; mark++) expect(hasPassed(mark, 100, mark, 0), `${mark}%`).toBe(true);
    expect(hasPassed(56.9, 100, 57, 0)).toBe(false);
  });

  it('notifies many people at once by their own settings, and survives one bad recipient', async () => {
    const { notifyMany } = await import('../src/lib/notify.js');
    const { runWithTenant } = await import('@enterprise-lms/database');
    await admin.notificationPreference.create({ data: { tenantId: T, userId: 's2', mutedCategories: ['LIVE'] } });
    const send = (title: string, ...ids: string[]) =>
      runWithTenant(T, () => notifyMany(ids.map((userId) => ({ tenantId: T, userId, category: 'LIVE', title }))));
    expect((await send('bulk', 's1', 's2', 'kid')).map(Boolean)).toEqual([true, false, true]);
    expect((await send('partial', 's1', 'ghost')).map(Boolean)).toEqual([true, false]);
    expect(await admin.notification.count({ where: { title: { in: ['bulk', 'partial'] } } })).toBe(3);
  });
});
