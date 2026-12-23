import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import os from 'os';
import path from 'path';
import vm from 'vm';
import zlib from 'zlib';
import { mkdtemp, readdir, rm } from 'fs/promises';
import { PrismaClient, type GlobalRole } from '@prisma/client';
import { startTestDatabase, TestDatabase } from '../../../packages/database/test-utils/embedded';

// Fixes in course content, against a real PostgreSQL (row-level security on) and local storage in a temp folder:
// SCORM packages in copied courses, start pages with encoded names, withdrawal after malware, retried completion,
// links after a withdrawal from the course, storage limits; live-class rooms after the end; the calendar file.

const PASSWORD = 'CorrectHorse1!';
const LK_KEY = 'APIkeyForTests';
const LK_SECRET = 'k'.repeat(40);
let db: TestDatabase;
let admin: PrismaClient;
let app: import('express').Express;
let scorm: typeof import('../src/lib/scorm.js');
let lk: typeof import('../src/lib/livekit.js');
let scan: typeof import('../src/lib/virus-scan.js');
let calendar: typeof import('../src/routes/calendar.routes.js');
let launcherHtml: typeof import('../src/routes/scorm-content.routes.js').launcherHtml;
let dir: string;
/** What the application asked of the media server. */
let roomCalls: string[] = [];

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
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fname.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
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

const manifest12 = (href: string) => `<?xml version="1.0"?>
<manifest identifier="m" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
  <metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion></metadata>
  <organizations default="org1"><organization identifier="org1"><title>Fire safety</title>
    <item identifier="i1"><title>Module</title><item identifier="i2" identifierref="r1"><title>Lesson</title></item></item>
  </organization></organizations>
  <resources><resource identifier="r1" type="webcontent" adlcp:scormtype="sco" href="${href}"><file href="${href}"/></resource></resources>
</manifest>`;

beforeAll(async () => {
  process.env.LIVEKIT_URL = 'wss://live.example.org';
  process.env.LIVEKIT_API_KEY = LK_KEY;
  process.env.LIVEKIT_API_SECRET = LK_SECRET;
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
  await user('boss', 'TENANT_ADMIN');
  await user('teacher', 'INSTRUCTOR');
  await user('teacher2', 'INSTRUCTOR');
  for (const s of ['s1', 's2', 's3']) await user(s, 'STUDENT');
  await admin.course.create({ data: { id: 'c1', tenantId: 't-h', code: 'C1', title: 'c1', status: 'PUBLISHED' } });
  await admin.courseInstructor.create({ data: { courseId: 'c1', userId: 'teacher', isPrimary: true } });
  for (const s of ['s1', 's2'])
    await admin.enrollment.create({ data: { id: `e-${s}`, tenantId: 't-h', courseId: 'c1', userId: s, status: 'IN_PROGRESS' } });
  await admin.module.create({ data: { id: 'm1', courseId: 'c1', title: 'Week 1' } });

  dir = await mkdtemp(path.join(os.tmpdir(), 'lms-content-test-'));
  process.env.DATABASE_URL = db.appUrl;
  app = (await import('../src/server.js')).app;
  scorm = await import('../src/lib/scorm.js');
  lk = await import('../src/lib/livekit.js');
  scan = await import('../src/lib/virus-scan.js');
  calendar = await import('../src/routes/calendar.routes.js');
  launcherHtml = (await import('../src/routes/scorm-content.routes.js')).launcherHtml;
  const storage = await import('../src/lib/storage.js');
  storage.setStorageDriver(storage.localDriver(dir));
  lk.setRoomClient({
    deleteRoom: async (room) => void roomCalls.push(`delete ${room}`),
    removeParticipant: async (room, id) => void roomCalls.push(`remove ${id} ${room}`),
  });
}, 240_000);

afterAll(async () => {
  scan?.setVirusScanner(undefined);
  lk?.setRoomClient(null);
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

const pages = (page: string) => ({ 'imsmanifest.xml': manifest12(encodeURI(page)), [page]: '<h1>Start</h1>', 'a/b.js': 'var x' });

/** Uploads a package to c1 and puts it in a lesson. */
async function addLesson(agent: request.Agent, entries: Record<string, string>, title: string) {
  const up = await agent
    .post('/api/v1/files')
    .query({ purpose: 'SCORM_PACKAGE', courseId: 'c1', filename: 'p.zip' })
    .set('content-type', 'application/zip')
    .send(zip(entries));
  expect(up.status).toBe(201);
  const pkg = await agent.post('/api/v1/courses/c1/scorm-packages').send({ fileId: up.body.data.id });
  expect(pkg.status, JSON.stringify(pkg.body)).toBe(201);
  const lesson = await admin.lesson.create({
    data: { moduleId: 'm1', title, contentType: 'SCORM_PACKAGE', scormPackageId: pkg.body.data.id },
  });
  return { packageId: pkg.body.data.id as string, fileId: up.body.data.id as string, lessonId: lesson.id };
}

const launch = async (who: string, packageId: string) => (await as(who)).get(`/api/v1/scorm-packages/${packageId}/launch`);
/** The path of a launch link's content folder, and requests to it on the content host. */
const contentBase = (url: string) => new URL(url).pathname.replace(/__launch$/, '');
const content = (p: string) => request(app).get(p).set('host', '127.0.0.1');
const commit = (base: string, cmi: Record<string, string>) => request(app).post(`${base}__commit`).set('host', '127.0.0.1').send({ cmi });
const passed = { 'cmi.core.lesson_status': 'passed' };
const storedFiles = async () => (await readdir(path.join(dir, 't-h'))).sort();

describe('SCORM start pages', () => {
  it('opens a page whose name is percent-encoded in the manifest', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('my page.html'), 'Spaces');
    expect((await admin.scormPackage.findUniqueOrThrow({ where: { id: packageId } })).launchPath).toBe('my page.html');
    const url = (await launch('s1', packageId)).body.data.url as string;
    const base = contentBase(url);
    const link = /LAUNCH = "([^"]*)"/.exec((await content(`${base}__launch`)).text)![1];
    expect(link).toBe('my%20page.html');
    expect((await content(base + link)).text).toBe('<h1>Start</h1>');
    await admin.lesson.delete({ where: { id: lessonId } });
  });

  it('builds links for old and new stored paths, and keeps the parameters as written', () => {
    const files = { 'my page.html': {}, '100%.html': {}, 'a/q?.html': {}, 'index.html': {} };
    expect(scorm.launchUrl('my%20page.html', files)).toBe('my%20page.html'); // stored before
    expect(scorm.launchUrl('my page.html?u=a%26b#x', files)).toBe('my%20page.html?u=a%26b#x');
    expect(scorm.launchUrl('100%.html', files)).toBe('100%25.html');
    expect(scorm.launchUrl('a/q?.html?x=1', files)).toBe('a/q%3F.html?x=1');
    expect(scorm.launchUrl('./index.html?n=हि', files)).toBe('index.html?n=%E0%A4%B9%E0%A4%BF');
  });
});

describe('the SCORM player', () => {
  /** Runs the player page's script with a stand-in browser. */
  function play() {
    const src = /<script>([\s\S]*)<\/script>/.exec(launcherHtml('T', '1.2', 'index.html', 'http://lms.test'))![1];
    const sent: { keepalive: boolean; cmi: Record<string, string> }[] = [];
    const listeners: Record<string, () => void> = {};
    let tick = () => undefined as unknown;
    let ok = true;
    const window = {} as { API: Record<string, (...a: string[]) => string> };
    vm.runInNewContext(src, {
      window,
      Blob,
      location: { pathname: '/scorm-content/t/__launch' },
      parent: { postMessage: () => undefined },
      document: { getElementById: () => ({}) },
      setInterval: (fn: () => void) => (tick = fn),
      addEventListener: (name: string, fn: () => void) => (listeners[name] = fn),
      fetch: async (url: string, init: { body?: string; keepalive?: boolean }) => {
        if (url.endsWith('__state')) return { json: async () => ({ cmi: {} }) };
        sent.push({ keepalive: !!init.keepalive, cmi: JSON.parse(init.body!).cmi });
        return { ok, json: async () => ({}) };
      },
    });
    const settle = () => new Promise((r) => setTimeout(r, 5));
    return { api: window.API, sent, settle, tick: () => tick(), hide: () => listeners.pagehide(), fail: (v: boolean) => (ok = !v) };
  }

  it('sends the last save of a finished lesson plainly, and again when it failed', async () => {
    const p = play();
    await p.settle();
    p.api.LMSInitialize('');
    p.api.LMSSetValue('cmi.suspend_data', 'x'.repeat(70_000));
    p.api.LMSSetValue('cmi.core.lesson_status', 'completed');
    p.fail(true);
    p.api.LMSFinish('');
    await p.settle();
    expect(p.sent.map((s) => s.keepalive)).toEqual([false]);
    p.fail(false);
    p.tick();
    await p.settle();
    expect(p.sent).toHaveLength(2);
    expect(p.sent[1].cmi['cmi.core.lesson_status']).toBe('completed');
    p.tick();
    p.hide();
    expect(p.sent).toHaveLength(2); // saved: nothing left to send
  });

  it('uses a keepalive request on leaving only when the data fits in one', async () => {
    const p = play();
    await p.settle();
    p.api.LMSInitialize('');
    p.api.LMSSetValue('cmi.suspend_data', 'x');
    p.hide();
    p.api.LMSSetValue('cmi.suspend_data', 'ह'.repeat(30_000)); // 90 KB in UTF-8
    p.hide();
    expect(p.sent.map((s) => s.keepalive)).toEqual([true, false]);
  });
});

describe('SCORM completion and access', () => {
  it('finishes the lesson on a later save when the first time could not', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Later');
    const other = await admin.lesson.create({ data: { moduleId: 'm1', title: 'Other' } });
    const base = contentBase((await launch('s1', packageId)).body.data.url);
    // Completed while the package was in no lesson.
    await admin.lesson.update({ where: { id: lessonId }, data: { scormPackageId: null } });
    expect((await commit(base, passed)).body.completed).toBe(true);
    await admin.lesson.update({ where: { id: lessonId }, data: { scormPackageId: packageId } });
    expect(await admin.lessonProgress.count({ where: { lessonId, userId: 's1' } })).toBe(0);
    expect((await commit(base, passed)).status).toBe(200);
    expect(await admin.lessonProgress.count({ where: { lessonId, userId: 's1' } })).toBe(1);
    await admin.lesson.deleteMany({ where: { id: { in: [lessonId, other.id] } } });
  });

  it('stops playing and saving when the learner leaves the course', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Leaving');
    const base = contentBase((await launch('s2', packageId)).body.data.url);
    expect((await content(`${base}index.html`)).status).toBe(200);
    await admin.enrollment.update({ where: { id: 'e-s2' }, data: { status: 'DROPPED' } });
    expect((await content(`${base}index.html`)).status).toBe(403);
    expect((await commit(base, passed)).status).toBe(403);
    await admin.enrollment.update({ where: { id: 'e-s2' }, data: { status: 'IN_PROGRESS' } });
    expect((await content(`${base}index.html`)).status).toBe(200);
    // Staff preview without an enrolment.
    const preview = contentBase((await t.get(`/api/v1/scorm-packages/${packageId}/launch`)).body.data.url);
    expect((await content(`${preview}index.html`)).status).toBe(200);
    await admin.lesson.delete({ where: { id: lessonId } });
  });
});

describe('SCORM in copied courses', () => {
  const learnIn = async (courseId: string, who: string) => {
    await admin.course.update({ where: { id: courseId }, data: { status: 'PUBLISHED' } });
    await admin.enrollment.create({ data: { tenantId: 't-h', courseId, userId: who, status: 'IN_PROGRESS' } });
  };

  it('gives the copy a package of its own that its learners can play and finish', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Fire safety');
    const res = await t.post('/api/v1/courses/c1/copy').send({ code: 'COPY1' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copyId = res.body.data.course.id as string;
    const lesson = await admin.lesson.findFirstOrThrow({ where: { title: 'Fire safety', module: { courseId: copyId } } });
    const copy = await admin.scormPackage.findUniqueOrThrow({ where: { id: lesson.scormPackageId! } });
    expect(copy.id).not.toBe(packageId);
    expect(copy.courseId).toBe(copyId);
    const original = await admin.scormPackage.findUniqueOrThrow({ where: { id: packageId } });
    const keys = (j: unknown) => Object.values(j as Record<string, { key: string }>).map((f) => f.key);
    expect(keys(copy.filesJson)).toHaveLength(3);
    expect(keys(copy.filesJson).filter((k) => keys(original.filesJson).includes(k))).toEqual([]);

    await learnIn(copyId, 's3'); // not in the original course
    expect((await launch('s3', packageId)).status).toBe(403);
    const base = contentBase((await launch('s3', copy.id)).body.data.url);
    expect((await content(`${base}index.html`)).text).toBe('<h1>Start</h1>');
    await commit(base, passed);
    expect((await admin.enrollment.findFirstOrThrow({ where: { courseId: copyId, userId: 's3' } })).status).toBe('COMPLETED');
    await admin.lesson.delete({ where: { id: lessonId } });
  });

  it('keeps older copies working, whose lessons still play the original course’s package', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Shared');
    await admin.course.create({
      data: {
        id: 'old-copy',
        tenantId: 't-h',
        code: 'OLD',
        title: 'Old copy',
        status: 'PUBLISHED',
        instructors: { create: { userId: 'teacher2', isPrimary: true } },
        modules: { create: { title: 'W', lessons: { create: { title: 'L', contentType: 'SCORM_PACKAGE', scormPackageId: packageId } } } },
      },
    });
    await learnIn('old-copy', 's3');
    const base = contentBase((await launch('s3', packageId)).body.data.url);
    expect((await content(`${base}index.html`)).status).toBe(200);
    await commit(base, passed);
    expect((await admin.enrollment.findFirstOrThrow({ where: { courseId: 'old-copy', userId: 's3' } })).status).toBe('COMPLETED');

    // Its teacher sees the results of that course's learners, not of the original's.
    const s1 = contentBase((await launch('s1', packageId)).body.data.url);
    await commit(s1, { 'cmi.core.lesson_status': 'incomplete' });
    const rows = (await (await as('teacher2')).get(`/api/v1/scorm-packages/${packageId}/attempts`)).body.data;
    expect(rows.map((r: { userId: string }) => r.userId)).toEqual(['s3']);

    // Restoring a version keeps the activity in the lesson.
    const boss = await as('boss');
    const v = await boss.post('/api/v1/courses/old-copy/versions').send({});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    const back = await boss.post(`/api/v1/courses/old-copy/versions/${v.body.data.id}/restore`).send({});
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await admin.lesson.count({ where: { scormPackageId: packageId, module: { courseId: 'old-copy' } } })).toBe(1);

    // A copy of the copy gets its own package.
    const again = await boss.post('/api/v1/courses/old-copy/copy').send({ code: 'OLD2' });
    expect(await admin.scormPackage.count({ where: { courseId: again.body.data.course.id } })).toBe(1);
    await admin.lesson.delete({ where: { id: lessonId } });
  });

  it('refuses a copy that would pass the storage limit, and leaves no files behind', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Big');
    await admin.plan.create({
      data: { id: 'p1', code: 'P1', name: 'P1', tier: 'STARTER', seatLimit: 100, storageGb: 1, monthlyPaise: 100, yearlyPaise: 1000 },
    });
    await admin.subscription.create({ data: { tenantId: 't-h', planId: 'p1', interval: 'MONTH', seats: 100, status: 'ACTIVE' } });
    try {
      // Unpacked files count: the original alone nearly fills the plan.
      const real = (await admin.scormPackage.findUniqueOrThrow({ where: { id: packageId } })).sizeBytes;
      await admin.scormPackage.update({ where: { id: packageId }, data: { sizeBytes: 700 * 1024 ** 2 } });
      const before = await storedFiles();
      const res = await t.post('/api/v1/courses/c1/copy').send({ code: 'TOOBIG' });
      expect(res.status).toBe(402);
      expect(await admin.course.count({ where: { code: 'TOOBIG' } })).toBe(0);
      expect(await storedFiles()).toEqual(before);

      // Over the limit already: nothing new, but a copy without files is still possible.
      await admin.scormPackage.update({ where: { id: packageId }, data: { sizeBytes: 1100 * 1024 ** 2 } });
      await admin.lesson.update({ where: { id: lessonId }, data: { scormPackageId: null } });
      expect((await t.post('/api/v1/courses/c1/copy').send({ code: 'NOFILES' })).status).toBe(201);
      const file = await admin.storedFile.findFirstOrThrow({ where: { courseId: 'c1', purpose: 'SCORM_PACKAGE' } });
      expect((await t.post('/api/v1/courses/c1/scorm-packages').send({ fileId: file.id })).status).toBe(402);
      await admin.scormPackage.update({ where: { id: packageId }, data: { sizeBytes: real } });
    } finally {
      await admin.subscription.deleteMany();
      await admin.lesson.delete({ where: { id: lessonId } });
    }
  });

  it('removes the copied files when the copy fails', async () => {
    const t = await as('teacher');
    const { packageId, lessonId } = await addLesson(t, pages('index.html'), 'Broken');
    const pkg = await admin.scormPackage.findUniqueOrThrow({ where: { id: packageId } });
    const files = pkg.filesJson as Record<string, { key: string }>;
    await admin.scormPackage.update({
      where: { id: packageId },
      data: { filesJson: { ...files, 'gone.html': { key: `t-h/${crypto.randomUUID()}`, size: 1, type: 'text/html' } } },
    });
    const before = await storedFiles();
    expect((await t.post('/api/v1/courses/c1/copy').send({ code: 'FAILS' })).status).toBe(500);
    expect(await storedFiles()).toEqual(before);
    await admin.lesson.delete({ where: { id: lessonId } });
  });
});

describe('a package withdrawn for malware', () => {
  afterEach(() => scan.setVirusScanner(null));

  it('stays withdrawn, copies included, after its zip is removed', async () => {
    const t = await as('teacher');
    const { packageId, fileId, lessonId } = await addLesson(t, pages('index.html'), 'Infected');
    const early = (await t.post('/api/v1/courses/c1/copy').send({ code: 'EARLY' })).body.data.course.id;
    await admin.storedFile.updateMany({ where: { id: { not: fileId } }, data: { scanStatus: 'CLEAN' } });
    scan.setVirusScanner({ scan: async () => ({ infected: true, signature: 'Test' }) } as never);
    expect((await scan.scanPendingFiles()).infected).toBe(1);
    expect((await launch('s1', packageId)).status).toBe(410);

    await admin.storedFile.delete({ where: { id: fileId } }); // as retention does
    expect((await launch('s1', packageId)).status).toBe(410);
    expect((await admin.scormPackage.findFirstOrThrow({ where: { courseId: early, title: 'Fire safety' } })).withdrawnAt).not.toBeNull();

    const late = (await t.post('/api/v1/courses/c1/copy').send({ code: 'LATE' })).body.data.course.id;
    const copy = await admin.scormPackage.findFirstOrThrow({ where: { courseId: late } });
    expect(copy.withdrawnAt).not.toBeNull();
    expect(copy.filesJson).toEqual({});
    await admin.lesson.delete({ where: { id: lessonId } });
  });
});

describe('live classes', () => {
  const hook = (event: string, identity: string, room: string, at = Date.now()) => {
    const raw = JSON.stringify({ event, createdAt: Math.floor(at / 1000), room: { name: room }, participant: { identity } });
    const token = jwt.sign({ iss: LK_KEY, sha256: crypto.createHash('sha256').update(raw).digest('base64') }, LK_SECRET, {
      expiresIn: 300,
    });
    return request(app)
      .post('/api/v1/integrations/livekit')
      .set('authorization', token)
      .set('content-type', 'application/webhook+json')
      .send(raw);
  };
  const start = async (t: request.Agent) => {
    const id = (
      await t
        .post('/api/v1/courses/c1/live-sessions')
        .send({ title: 'Long class', scheduledAt: new Date(Date.now() + 60_000).toISOString(), durationMins: 480 })
    ).body.data.id as string;
    await t.post(`/api/v1/live-sessions/${id}/start`);
    return { id, room: (await admin.liveSession.findUniqueOrThrow({ where: { id } })).roomName };
  };

  it('closes the room at the end, and again when someone returns with an old token', async () => {
    const t = await as('teacher');
    const { id, room } = await start(t);
    const join = await (await as('s1')).post(`/api/v1/live-sessions/${id}/join`);
    const token = jwt.decode(join.body.data.token) as { exp: number; iat: number };
    expect(token.exp - token.iat).toBeLessThanOrEqual(600);
    await hook('participant_joined', 's1', room, Date.now() - 60_000);
    roomCalls = [];
    expect((await t.post(`/api/v1/live-sessions/${id}/end`)).status).toBe(200);
    expect(roomCalls).toEqual([`delete ${room}`]);

    const spent = () => admin.liveAttendance.findFirstOrThrow({ where: { sessionId: id, userId: 's1' } });
    const { totalSeconds } = await spent();
    const later = Date.now() + 3_600_000;
    expect((await hook('participant_joined', 's1', room, later)).body.ignored).toBe('class is not live');
    await hook('participant_left', 's1', room, later + 600_000);
    expect(await spent()).toMatchObject({ totalSeconds, activeSince: null });
    expect(roomCalls).toHaveLength(2);
  });

  it('counts no time after the end for someone recorded as still inside', async () => {
    const t = await as('teacher');
    const { id, room } = await start(t);
    await t.post(`/api/v1/live-sessions/${id}/end`);
    const { endedAt } = await admin.liveSession.findUniqueOrThrow({ where: { id } });
    await admin.liveAttendance.create({
      data: { tenantId: 't-h', sessionId: id, userId: 's1', firstJoinedAt: endedAt!, activeSince: new Date(endedAt!.getTime() - 60_000) },
    });
    await hook('participant_left', 's1', room, endedAt!.getTime() + 3_600_000);
    expect((await admin.liveAttendance.findFirstOrThrow({ where: { sessionId: id } })).totalSeconds).toBe(60);
  });

  it('puts a learner out who is withdrawn from the course, and keeps them out', async () => {
    const t = await as('teacher');
    const { id, room } = await start(t);
    roomCalls = [];
    expect((await t.delete('/api/v1/enrollments/e-s2')).status).toBe(200);
    expect(roomCalls).toEqual([`remove s2 ${room}`]);
    expect((await hook('participant_joined', 's2', room)).body.ignored).toBe('not in this course');
    expect(roomCalls).toHaveLength(2);
    expect(await admin.liveAttendance.count({ where: { sessionId: id } })).toBe(0);
    expect((await hook('participant_joined', 'teacher', room)).body).toEqual({ ok: true });
    await t.post(`/api/v1/live-sessions/${id}/end`);
    await admin.enrollment.update({ where: { id: 'e-s2' }, data: { status: 'IN_PROGRESS' } });
  });

  it('asks the media server over https with a token for just that, and treats a closed room as done', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 404 }));
    try {
      await lk.httpRoomClient.removeParticipant('lms_a_b', 'u1');
      const [url, init] = fetched.mock.calls[0];
      expect(url).toBe('https://live.example.org/twirp/livekit.RoomService/RemoveParticipant');
      expect(JSON.parse(String(init!.body))).toEqual({ room: 'lms_a_b', identity: 'u1' });
      const auth = (init!.headers as Record<string, string>).authorization.replace('Bearer ', '');
      expect(jwt.verify(auth, LK_SECRET, { issuer: LK_KEY })).toMatchObject({ video: { roomAdmin: true, room: 'lms_a_b' } });
      fetched.mockImplementation(async () => new Response('{}', { status: 500 }));
      await expect(lk.httpRoomClient.deleteRoom('lms_a_b')).rejects.toThrow('500');
    } finally {
      fetched.mockRestore();
    }
  });
});

describe('the calendar file', () => {
  it('folds long lines by bytes and never inside a character', () => {
    const line = `SUMMARY:${'हिन्दी 😀 '.repeat(20)}`;
    const folded = calendar.fold(line).split('\r\n');
    expect(folded.length).toBeGreaterThan(2);
    for (const l of folded) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(folded.map((l, i) => (i ? l.slice(1) : l)).join('')).toBe(line);
    expect(folded.join('')).not.toContain('\ufffd');
    expect(calendar.fold('x'.repeat(75))).toBe('x'.repeat(75));
  });

  it('hides the dates of a draft course from its learners, not from its staff', async () => {
    await admin.course.create({
      data: { id: 'draft', tenantId: 't-h', code: 'DR', title: 'Draft', instructors: { create: { userId: 'teacher', isPrimary: true } } },
    });
    await admin.enrollment.create({ data: { tenantId: 't-h', courseId: 'draft', userId: 's1' } });
    await admin.assignment.create({
      data: {
        id: 'secret',
        tenantId: 't-h',
        courseId: 'draft',
        title: 'Secret',
        instructions: 'x',
        dueDate: new Date(Date.now() + 86_400_000),
      },
    });
    const titles = async (who: string) =>
      (await (await as(who)).get('/api/v1/calendar/events')).body.data.map((e: { title: string }) => e.title);
    expect(await titles('s1')).not.toContain('DR: Secret due');
    expect(await titles('teacher')).toContain('DR: Secret due');
  });

  it('keeps upcoming events when there are more than fit, and says that some are missing', async () => {
    const boss = await as('boss');
    const at = (days: number) => new Date(Date.now() + days * 86_400_000);
    const row = (title: string, d: Date) => ({
      tenantId: 't-h',
      createdById: 'boss',
      title,
      category: 'LECTURE' as const,
      startsAt: d,
      endsAt: d,
      timezone: 'UTC',
    });
    await admin.calendarEvent.createMany({ data: Array.from({ length: 510 }, (_, i) => row(`Old ${i}`, at(-400 + i / 10))) });
    await admin.calendarEvent.create({ data: row('Coming up', at(3)) });
    const file = await boss.get('/api/v1/calendar/export.ics');
    expect(file.text).toContain('SUMMARY:Coming up');
    expect(file.text).not.toContain('SUMMARY:Old');
    expect(file.headers['x-export-truncated']).toBeUndefined();

    const all = await boss.get('/api/v1/calendar/export.ics').query({ from: at(-500).toISOString() });
    expect(all.headers['x-export-truncated']).toBe('true');
    expect(all.text.match(/BEGIN:VEVENT/g)).toHaveLength(500);
  });
});
