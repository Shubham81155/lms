import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { mkdtemp, rm } from 'fs/promises';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Course versions and outline imports against a real PostgreSQL (row-level security on): saving, diffing and
// restoring versions without losing learner progress, and the CSV / Common Cartridge dry run and confirm,
// including archives with unsafe paths.

const PASSWORD = 'CorrectHorse1!';
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let dir: string;

/** A zip with stored (uncompressed) entries. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const fname = Buffer.from(name);
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fname.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fname.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fname, data);
    centrals.push(central, fname);
    offset += 30 + fname.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const MANIFEST = `<?xml version="1.0"?>
<manifest identifier="cc" xmlns="http://www.imsglobal.org/xsd/imsccv1p1/imscp_v1p1">
  <metadata><schema>IMS Common Cartridge</schema><schemaversion>1.1.0</schemaversion></metadata>
  <organizations><organization identifier="org" structure="rooted-hierarchy"><item identifier="root">
    <item identifier="m1"><title>Week 1</title>
      <item identifier="i1" identifierref="r1"><title>Welcome</title></item>
      <item identifier="i2" identifierref="r2"><title>Reading list</title></item>
      <item identifier="i3" identifierref="r3"><title>Class chat</title></item>
      <item identifier="i4" identifierref="r4"><title>Week 1 quiz</title></item>
      <item identifier="i5" identifierref="r5"><title>Lecture video</title></item>
    </item>
  </item></organization></organizations>
  <resources>
    <resource identifier="r1" type="webcontent" href="pages/welcome.html"><file href="pages/welcome.html"/></resource>
    <resource identifier="r2" type="imswl_xmlv1p1" href="links/list.xml"><file href="links/list.xml"/></resource>
    <resource identifier="r3" type="imsdt_xmlv1p1" href="forum/chat.xml"><file href="forum/chat.xml"/></resource>
    <resource identifier="r4" type="imsqti_xmlv1p2/imscc_xmlv1p1/assessment" href="quiz/q1.xml"><file href="quiz/q1.xml"/></resource>
    <resource identifier="r5" type="webcontent" href="media/lecture.mp4"><file href="media/lecture.mp4"/></resource>
  </resources>
</manifest>`;

const choice = (id: string, text: string, opts: [string, string][], right: string, card = 'Single') => `
<item ident="${id}"><presentation><material><mattext texttype="text/html">${text}</mattext></material>
<response_lid ident="resp_${id}" rcardinality="${card}"><render_choice>
${opts.map(([i, t]) => `<response_label ident="${i}"><material><mattext>${t}</mattext></material></response_label>`).join('')}
</render_choice></response_lid></presentation>
<resprocessing><respcondition continue="No"><conditionvar><varequal respident="resp_${id}">${right}</varequal></conditionvar><setvar action="Set" varname="SCORE">100</setvar></respcondition></resprocessing></item>`;

const QTI = `<?xml version="1.0"?><questestinterop><assessment ident="a1" title="Week 1 check"><section ident="s">
${choice(
  'q1',
  '&lt;p&gt;2 + 2 = ?&lt;/p&gt;',
  [
    ['a', '3'],
    ['b', '4'],
  ],
  'b'
)}
${choice(
  'q2',
  'Pick all primes',
  [
    ['a', '2'],
    ['b', '3'],
  ],
  'a',
  'Multiple'
)}
<item ident="q3"><presentation><material><mattext>Explain</mattext></material><response_str ident="r"><render_fib/></response_str></presentation></item>
</section></assessment></questestinterop>`;

const cartridge = (extra: Record<string, string> = {}) => ({
  'imsmanifest.xml': MANIFEST,
  'pages/welcome.html':
    '<html><head><title>Welcome page</title><script>alert(1)</script></head><body><h1>Hello</h1><p>Read <a href="https://example.org/x">this</a> &amp; <img src="a.png"> that.</p><script>steal()</script></body></html>',
  'links/list.xml': '<webLink xmlns="x"><title>Reading</title><url href="https://example.org/reading"/></webLink>',
  'forum/chat.xml': '<topic/>',
  'quiz/q1.xml': QTI,
  'media/lecture.mp4': 'x',
  ...extra,
});

beforeAll(async () => {
  db = await startTestDatabase();
  admin = new PrismaClient({ datasourceUrl: db.adminUrl });
  await admin.tenant.create({ data: { id: 't-h', slug: 'harvard', name: 'harvard' } });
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
  await user('teacher', 'INSTRUCTOR');
  await user('ta', 'TEACHING_ASSISTANT');
  await user('s1', 'STUDENT');
  await user('other', 'INSTRUCTOR');
  await admin.course.create({ data: { id: 'c1', tenantId: 't-h', code: 'C1', title: 'Course one', status: 'PUBLISHED' } });
  await admin.courseInstructor.createMany({
    data: [
      { courseId: 'c1', userId: 'teacher', isPrimary: true },
      { courseId: 'c1', userId: 'ta', isPrimary: false },
    ],
  });
  await admin.enrollment.create({ data: { tenantId: 't-h', courseId: 'c1', userId: 's1', status: 'IN_PROGRESS' } });
  await admin.module.create({ data: { id: 'm1', courseId: 'c1', title: 'Week 1', orderIndex: 0 } });
  await admin.lesson.createMany({
    data: [
      { id: 'l1', moduleId: 'm1', title: 'Intro', orderIndex: 0, bodyContent: 'original intro' },
      { id: 'l2', moduleId: 'm1', title: 'Basics', orderIndex: 1, bodyContent: 'basics' },
    ],
  });

  dir = await mkdtemp(path.join(os.tmpdir(), 'lms-versions-test-'));
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  const storage = await import('../src/lib/storage.js');
  storage.setStorageDriver(storage.localDriver(dir));
}, 240_000);

afterAll(async () => {
  await admin?.$disconnect();
  await db?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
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

const upload = (agent: request.Agent, body: Buffer, filename = 'course.imscc') =>
  agent
    .post('/api/v1/files')
    .query({ purpose: 'COURSE_IMPORT', courseId: 'c1', filename })
    .set('content-type', 'application/zip')
    .send(body);

describe('versions', () => {
  let v1: string;

  it('saves a version on request and lists it; only editors may save, staff may read, outsiders see nothing', async () => {
    const t = await as('teacher');
    const saved = await t.post('/api/v1/courses/c1/versions').send({ label: 'Before edits' });
    expect(saved.status).toBe(201);
    expect(saved.body.data).toMatchObject({ versionNumber: 1, kind: 'MANUAL', label: 'Before edits', moduleCount: 1, lessonCount: 2 });
    v1 = saved.body.data.id;
    expect((await t.get('/api/v1/courses/c1/versions')).body.data).toHaveLength(1);
    expect((await (await as('ta')).get('/api/v1/courses/c1/versions')).status).toBe(200);
    expect((await (await as('ta')).post('/api/v1/courses/c1/versions').send({})).status).toBe(403);
    expect((await (await as('s1')).get('/api/v1/courses/c1/versions')).status).toBe(403);
    expect((await (await as('other')).get('/api/v1/courses/c1/versions')).status).toBe(403);
    expect(await admin.auditLog.count({ where: { action: 'COURSE_VERSION_SAVED' } })).toBe(1);
  });

  it('shows the outline without lesson text', async () => {
    const t = await as('teacher');
    const res = await t.get(`/api/v1/courses/c1/versions/${v1}`);
    expect(res.body.data.modules[0].lessons.map((l: { title: string }) => l.title)).toEqual(['Intro', 'Basics']);
    expect(JSON.stringify(res.body)).not.toContain('original intro');
  });

  it('writes a version when a course is published', async () => {
    const t = await as('teacher');
    await t.put('/api/v1/courses/c1').send({ status: 'DRAFT' });
    const before = await admin.courseVersion.count({ where: { courseId: 'c1', kind: 'PUBLISH' } });
    expect((await t.put('/api/v1/courses/c1').send({ status: 'PUBLISHED' })).status).toBe(200);
    expect(await admin.courseVersion.count({ where: { courseId: 'c1', kind: 'PUBLISH' } })).toBe(before + 1);
    // An edit that is not a publish writes nothing.
    await t.put('/api/v1/courses/c1').send({ description: 'x' });
    expect(await admin.courseVersion.count({ where: { courseId: 'c1', kind: 'PUBLISH' } })).toBe(before + 1);
  });

  it('diffs a version against the current course', async () => {
    const t = await as('teacher');
    await admin.lesson.update({ where: { id: 'l1' }, data: { bodyContent: 'edited intro', title: 'Intro (new)' } });
    await admin.lesson.delete({ where: { id: 'l2' } });
    await admin.lesson.create({ data: { id: 'l3', moduleId: 'm1', title: 'Extra', orderIndex: 5 } });
    await admin.module.create({ data: { id: 'm2', courseId: 'c1', title: 'Week 2', orderIndex: 1 } });
    const res = await t.get(`/api/v1/courses/c1/versions/${v1}/diff`);
    expect(res.status).toBe(200);
    const d = res.body.data.diff;
    expect(d.summary).toMatchObject({ lessonsAdded: 1, lessonsRemoved: 1, lessonsChanged: 1, modulesAdded: 1 });
    expect(d.lessons.changed[0]).toMatchObject({ id: 'l1', fields: ['title', 'bodyContent'] });
    expect((await t.get(`/api/v1/courses/c1/versions/${v1}/diff?against=nope`)).status).toBe(404);
  });

  it('restores without losing learner progress, and can be undone', async () => {
    const t = await as('teacher');
    // The learner finished l3, a lesson the saved version does not have, and l1.
    await admin.lessonProgress.createMany({
      data: [
        { tenantId: 't-h', courseId: 'c1', userId: 's1', lessonId: 'l1' },
        { tenantId: 't-h', courseId: 'c1', userId: 's1', lessonId: 'l3' },
      ],
    });
    const res = await t.post(`/api/v1/courses/c1/versions/${v1}/restore`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      modules: 1,
      lessons: 2,
      keptLessonsWithProgress: 1,
      removedModules: 1,
      courseStatus: 'DRAFT',
      statusChanged: true,
    });
    const lessons = await admin.lesson.findMany({ where: { module: { courseId: 'c1' } }, orderBy: { orderIndex: 'asc' } });
    expect(lessons.map((l) => l.id)).toEqual(['l1', 'l2', 'l3']);
    expect(lessons[0]).toMatchObject({ title: 'Intro', bodyContent: 'original intro' });
    // Progress rows survived, with the same lesson ids.
    expect(await admin.lessonProgress.count({ where: { userId: 's1', lessonId: { in: ['l1', 'l3'] } } })).toBe(2);
    expect(await admin.module.count({ where: { courseId: 'c1', title: 'Week 2' } })).toBe(0);
    expect((await admin.course.findUniqueOrThrow({ where: { id: 'c1' } })).status).toBe('DRAFT');
    // The backup holds the state before the restore.
    const backup = await admin.courseVersion.findUniqueOrThrow({ where: { id: res.body.data.backupVersionId } });
    expect(backup.kind).toBe('PRE_RESTORE');
    expect(JSON.stringify(backup.snapshotJson)).toContain('Week 2');
    expect((await (await as('ta')).post(`/api/v1/courses/c1/versions/${v1}/restore`)).status).toBe(403);
    expect(await admin.auditLog.count({ where: { action: 'COURSE_VERSION_RESTORED' } })).toBe(1);
  });
});

describe('CSV import', () => {
  const csv = [
    'Module,Lesson,Type,Minutes,Content,URL',
    'Unit A,Welcome,RICHTEXT,5,"Hello, world",',
    'Unit A,Watch,VIDEO,10,,https://example.org/v.mp4',
    'Unit A,Bad type,SCORM,5,,',
    'Unit A,Bad url,RICHTEXT,5,,javascript:alert(1)',
    'Unit B,,,,,',
    ',Orphan,,,,',
  ].join('\n');

  it('previews with a per-row report and creates nothing', async () => {
    const t = await as('teacher');
    const modulesBefore = await admin.module.count({ where: { courseId: 'c1' } });
    const res = await t.post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv });
    expect(res.status).toBe(201);
    const { report, outline } = res.body.data;
    expect(report.counts).toMatchObject({ modules: 2, lessons: 2, rejected: 3 });
    expect(report.rejected.map((r: { item: string }) => r.item)).toEqual(['Row 4: Bad type', 'Row 5: Bad url', 'Row 7']);
    expect(outline.modules[0].lessons.map((l: { title: string }) => l.title)).toEqual(['Welcome', 'Watch']);
    expect(await admin.module.count({ where: { courseId: 'c1' } })).toBe(modulesBefore);
  });

  it('confirms once: adds after existing modules, writes a backup, refuses a second confirm', async () => {
    const t = await as('teacher');
    const preview = await t.post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv });
    const id = preview.body.data.id;
    expect((await (await as('ta')).post(`/api/v1/courses/c1/imports/${id}/confirm`)).status).toBe(403);
    const res = await t.post(`/api/v1/courses/c1/imports/${id}/confirm`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ modules: 2, lessons: 2 });
    const mods = await admin.module.findMany({ where: { courseId: 'c1' }, orderBy: { orderIndex: 'asc' }, include: { lessons: true } });
    expect(mods.slice(-2).map((m) => m.title)).toEqual(['Unit A', 'Unit B']);
    expect(mods.find((m) => m.title === 'Unit A')!.lessons).toHaveLength(2);
    expect((await admin.courseVersion.findUniqueOrThrow({ where: { id: res.body.data.backupVersionId } })).kind).toBe('PRE_IMPORT');
    expect((await t.post(`/api/v1/courses/c1/imports/${id}/confirm`)).status).toBe(409);
    expect((await t.get(`/api/v1/courses/c1/imports/${id}`)).body.data.status).toBe('APPLIED');
  });

  it('refuses an expired preview and bad input', async () => {
    const t = await as('teacher');
    const id = (await t.post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv })).body.data.id;
    await admin.courseImport.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await t.post(`/api/v1/courses/c1/imports/${id}/confirm`)).status).toBe(409);
    // A day later the next preview removes it.
    await admin.courseImport.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 25 * 3_600_000) } });
    await t.post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv });
    expect(await admin.courseImport.count({ where: { id } })).toBe(0);
    expect((await t.post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv: 'Lesson\nx' })).status).toBe(400);
    expect((await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC' })).status).toBe(400);
    // The course is a draft by now, so a learner is told it does not exist.
    expect([403, 404]).toContain((await (await as('s1')).post('/api/v1/courses/c1/imports').send({ format: 'CSV', csv })).status);
  });
});

describe('Common Cartridge import', () => {
  it('reads pages, links and simple quizzes and refuses the rest item by item', async () => {
    const t = await as('teacher');
    const up = await upload(t, zip(cartridge()));
    expect(up.status).toBe(201);
    const res = await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: up.body.data.id });
    expect(res.status).toBe(201);
    const { report, outline } = res.body.data;
    expect(outline.modules).toEqual([
      {
        title: 'Week 1',
        lessons: [
          { title: 'Welcome', contentType: 'RICHTEXT' },
          { title: 'Reading list', contentType: 'RICHTEXT' },
        ],
      },
    ]);
    expect(outline.quizzes).toEqual([{ title: 'Week 1 check', questions: 1 }]);
    const refused = Object.fromEntries(report.rejected.map((r: { item: string; reason: string }) => [r.item, r.reason]));
    expect(refused['Class chat']).toMatch(/discussion/);
    expect(refused['Lecture video']).toMatch(/not a web page/);
    expect(Object.keys(refused).some((k) => k.includes('question 2'))).toBe(true);
    expect(Object.keys(refused).some((k) => k.includes('question 3'))).toBe(true);
    expect(report.warnings.some((w: { reason: string }) => /image/.test(w.reason))).toBe(true);

    const id = res.body.data.id;
    expect((await t.post(`/api/v1/courses/c1/imports/${id}/confirm`)).status).toBe(200);
    const lesson = await admin.lesson.findFirstOrThrow({
      where: { title: 'Welcome', bodyContent: { contains: 'Hello' }, estimatedMinutes: 1, module: { courseId: 'c1' } },
    });
    // Plain text only: no markup or script content survives.
    expect(lesson.bodyContent).toContain('Hello');
    expect(lesson.bodyContent).toContain('this (https://example.org/x)');
    expect(lesson.bodyContent).not.toMatch(/<|alert|steal/);
    const quiz = await admin.quiz.findFirstOrThrow({ where: { title: 'Week 1 check' }, include: { questions: true } });
    expect(quiz.questions).toHaveLength(1);
    expect((quiz.questions[0].optionsJson as { isCorrect: boolean; text: string }[]).find((o) => o.isCorrect)!.text).toBe('4');
  });

  it('refuses archives with a path that escapes the folder (zip-slip), and nothing is created', async () => {
    const t = await as('teacher');
    const modules = await admin.module.count({ where: { courseId: 'c1' } });
    for (const evil of ['../evil.html', '/etc/passwd', 'a/../../b.html', 'C:/x.html', '..\\win.html']) {
      const up = await upload(t, zip(cartridge({ [evil]: 'x' })));
      const res = await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: up.body.data.id });
      expect(res.status, evil).toBe(400);
      expect(res.body.error, evil).toMatch(/unsafe path/);
    }
    expect(await admin.module.count({ where: { courseId: 'c1' } })).toBe(modules);
  });

  it('refuses a non-zip, a missing manifest, a SCORM package, an entity bomb and other courses\u2019 files', async () => {
    const t = await as('teacher');
    const why = async (body: Buffer) => {
      const up = await upload(t, body);
      const r = await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: up.body.data.id });
      expect(r.status).toBe(400);
      return r.body.error as string;
    };
    expect(await why(Buffer.from('not a zip'))).toMatch(/not a zip/);
    expect(await why(zip({ 'index.html': 'x' }))).toMatch(/no imsmanifest.xml/);
    expect(await why(zip({ 'imsmanifest.xml': '<manifest><metadata><schema>ADL SCORM</schema></metadata></manifest>' }))).toMatch(/SCORM/);
    expect(await why(zip({ 'imsmanifest.xml': '<!DOCTYPE m [<!ENTITY a "aaaa">]><manifest/>' }))).toMatch(/entity/i);
    const other = await (await as('other')).post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: 'x' });
    expect([403, 404]).toContain(other.status);
    expect((await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: 'nonexistent' })).status).toBe(400);
  });

  it('refuses to unzip a cartridge that declares more files than allowed', async () => {
    const t = await as('teacher');
    const many: Record<string, string> = { 'imsmanifest.xml': MANIFEST };
    for (let i = 0; i < 5001; i++) many[`f/${i}.txt`] = '';
    const up = await upload(t, zip(many));
    const r = await t.post('/api/v1/courses/c1/imports').send({ format: 'IMSCC', fileId: up.body.data.id });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/at most 5000 files/);
  });
});
