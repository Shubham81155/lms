import { Router } from 'express';
import { z } from 'zod';
import { createWriteStream } from 'fs';
import { readFile, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { Prisma } from '@enterprise-lms/database';
import { prisma } from '../lib/prisma';
import { HttpError, route } from '../lib/http';
import { idSchema, parseBody, parseQuery } from '../lib/validate';
import { requireCourseEditor, requireCourseStaff } from '../lib/access';
import { logAuditEvent } from '../lib/audit';
import { authenticateJWT, tenantIdOf } from '../middleware/auth';
import { storage } from '../lib/storage';
import {
  diffSnapshots,
  MAX_MANUAL_VERSIONS,
  restoreVersion,
  saveVersion,
  snapshotCourse,
  versionView,
  type Snapshot,
} from '../lib/course-versions';
import {
  applyPlan,
  IMPORT_LIMITS,
  parseCartridge,
  parseOutlineCsv,
  readCartridge,
  type ImportPlan,
  type ImportResult,
} from '../lib/course-import';
import { recomputeCourseProgress } from '../lib/course-progress';

// Mounted at /api/v1. Course versions: immutable snapshots of a course's settings, modules and lessons, saved
// when the course is published, on request, and before a restore or an import. Course imports: a CSV outline or
// an IMS Common Cartridge is read into a preview (nothing is created), then confirmed.

const router = Router();
router.use(['/courses/:id/versions', '/courses/:id/imports'], authenticateJWT);

export const saveVersionSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
});

export const diffQuery = z.object({
  /** Another version's id, or "current" (the default) for the course as it is now. */
  against: z.string().trim().min(1).max(64).default('current'),
});

export const createImportSchema = z
  .object({
    format: z.enum(['CSV', 'IMSCC']),
    /** CSV: the file's text. */
    csv: z.string().max(IMPORT_LIMITS.csvBytes).optional(),
    /** IMSCC (and CSV, alternatively): an uploaded file (POST /files, purpose COURSE_IMPORT) of this course. */
    fileId: idSchema.optional(),
  })
  .refine(
    (b) => (b.format === 'CSV' ? !!b.csv !== !!b.fileId : !!b.fileId && !b.csv),
    'Send the CSV text (or fileId) for CSV, a fileId for IMSCC'
  );

/** At most two cartridges are unpacked at a time per server. */
let reading = 0;
const MAX_CONCURRENT_READS = 2;
const PREVIEW_MINUTES = 60;

async function loadVersion(courseId: string, tenantId: string, versionId: string) {
  const v = await prisma.courseVersion.findFirst({ where: { id: versionId, courseId, tenantId } });
  if (!v) throw new HttpError(404, 'Version not found');
  return v;
}

/** GET /api/v1/courses/:id/versions (course staff): newest first, without the content. */
router.get(
  '/courses/:id/versions',
  route('Failed to load the course versions', async (req, res) => {
    const access = await requireCourseStaff(req, idSchema.parse(req.params.id));
    const list = await prisma.courseVersion.findMany({
      where: { courseId: access.course.id },
      orderBy: { versionNumber: 'desc' },
      take: 500,
      select: {
        id: true,
        versionNumber: true,
        kind: true,
        label: true,
        createdById: true,
        moduleCount: true,
        lessonCount: true,
        createdAt: true,
      },
    });
    return res.json({ data: list.map(versionView) });
  })
);

/** POST /api/v1/courses/:id/versions {label?}: save the course as it is now as a version (course editors). Audited. */
router.post(
  '/courses/:id/versions',
  route('Failed to save the version', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseEditor(req, idSchema.parse(req.params.id));
    const { label } = parseBody(req, saveVersionSchema);
    const manual = await prisma.courseVersion.count({ where: { courseId: access.course.id, kind: 'MANUAL' } });
    if (manual >= MAX_MANUAL_VERSIONS) throw new HttpError(409, `A course can have at most ${MAX_MANUAL_VERSIONS} saved versions`);
    const version = await saveVersion({ tenantId, courseId: access.course.id, kind: 'MANUAL', createdById: req.user!.id, label });
    await logAuditEvent({
      tenantId,
      userId: req.user!.id,
      action: 'COURSE_VERSION_SAVED',
      resourceType: 'COURSE',
      resourceId: access.course.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      diffJson: { versionId: version.id, versionNumber: version.versionNumber, kind: 'MANUAL', label: version.label },
    });
    return res.status(201).json({ data: versionView(version) });
  })
);

/** GET /api/v1/courses/:id/versions/:versionId (course staff): the version with its outline (titles, no lesson text). */
router.get(
  '/courses/:id/versions/:versionId',
  route('Failed to load the version', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseStaff(req, idSchema.parse(req.params.id));
    const v = await loadVersion(access.course.id, tenantId, idSchema.parse(req.params.versionId));
    const snap = v.snapshotJson as unknown as Snapshot;
    return res.json({
      data: {
        ...versionView(v),
        course: snap.course ? { title: snap.course.title, passingGradePercent: snap.course.passingGradePercent } : null,
        modules: (snap.modules ?? []).map((m) => ({
          id: m.id,
          title: m.title,
          lessons: m.lessons.map((l) => ({ id: l.id, title: l.title, contentType: l.contentType })),
        })),
        quizzes: snap.quizzes ?? [],
        assignments: snap.assignments ?? [],
      },
    });
  })
);

/** GET /api/v1/courses/:id/versions/:versionId/diff?against=current|<versionId> (course staff): what changed from this version to the other. */
router.get(
  '/courses/:id/versions/:versionId/diff',
  route('Failed to compare the versions', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseStaff(req, idSchema.parse(req.params.id));
    const { against } = parseQuery(req, diffQuery);
    const from = await loadVersion(access.course.id, tenantId, idSchema.parse(req.params.versionId));
    const other = against === 'current' ? null : await loadVersion(access.course.id, tenantId, against);
    const to = other ? (other.snapshotJson as unknown as Snapshot) : await snapshotCourse(prisma, access.course.id);
    return res.json({
      data: {
        from: { id: from.id, versionNumber: from.versionNumber },
        to: other ? { id: other.id, versionNumber: other.versionNumber } : { id: 'current', versionNumber: null },
        diff: diffSnapshots(from.snapshotJson as unknown as Snapshot, to),
      },
    });
  })
);

/**
 * POST /api/v1/courses/:id/versions/:versionId/restore (course editors)
 * Makes the course's settings, modules and lessons match the version. Learner progress and submissions stay:
 * lessons are updated in place, and lessons learners have finished are kept even if the version lacks them.
 * Quizzes and assignments are not touched. A published course goes back to draft. A backup version of the
 * current state is written first. Audited.
 */
router.post(
  '/courses/:id/versions/:versionId/restore',
  route('Failed to restore the version', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseEditor(req, idSchema.parse(req.params.id));
    const result = await restoreVersion(tenantId, access.course.id, idSchema.parse(req.params.versionId), { id: req.user!.id });
    await logAuditEvent({
      tenantId,
      userId: req.user!.id,
      action: 'COURSE_VERSION_RESTORED',
      resourceType: 'COURSE',
      resourceId: access.course.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      diffJson: { ...result },
    });
    return res.json({ data: result });
  })
);

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const importView = (i: {
  id: string;
  format: string;
  filename: string | null;
  status: string;
  planJson: unknown;
  reportJson: unknown;
  expiresAt: Date;
  appliedAt: Date | null;
  createdAt: Date;
}) => {
  const plan = i.planJson as ImportPlan;
  return {
    id: i.id,
    format: i.format,
    filename: i.filename,
    status: i.status,
    expiresAt: i.expiresAt,
    appliedAt: i.appliedAt,
    createdAt: i.createdAt,
    report: i.reportJson as ImportResult['report'],
    outline: {
      modules: plan.modules.map((m) => ({
        title: m.title,
        lessons: m.lessons.map((l) => ({ title: l.title, contentType: l.contentType })),
      })),
      quizzes: plan.quizzes.map((q) => ({ title: q.title, questions: q.questions.length })),
    },
  };
};

/**
 * POST /api/v1/courses/:id/imports {format, csv | fileId} (course editors): a dry run. Reads a CSV outline or an
 * IMS Common Cartridge (.imscc, uploaded with purpose COURSE_IMPORT) and answers with what would be added and
 * what was refused, item by item. Nothing is created until the preview is confirmed.
 */
router.post(
  '/courses/:id/imports',
  route('Failed to read the import', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseEditor(req, idSchema.parse(req.params.id));
    const input = parseBody(req, createImportSchema);

    let filename: string | null = null;
    let result: ImportResult;
    if (input.format === 'CSV' && input.csv !== undefined) {
      result = parseOutlineCsv(input.csv);
    } else {
      const upload = await prisma.storedFile.findFirst({
        where: { id: input.fileId, tenantId, courseId: access.course.id, purpose: 'COURSE_IMPORT' },
      });
      if (!upload) throw new HttpError(400, 'Upload the file for this course first (purpose COURSE_IMPORT)');
      if (upload.scanStatus === 'INFECTED') throw new HttpError(410, 'This file was withdrawn because a virus scan found malware in it.');
      filename = upload.filename;
      if (reading >= MAX_CONCURRENT_READS) throw new HttpError(429, 'Other imports are being read; try again in a minute');
      reading++;
      const temp = path.join(os.tmpdir(), `lms-import-${randomUUID()}`);
      try {
        await pipeline(await storage().open(upload.storageKey), createWriteStream(temp));
        if (input.format === 'CSV') {
          const raw = await readFile(temp);
          if (raw.length > IMPORT_LIMITS.csvBytes) throw new HttpError(400, 'The CSV is larger than 1 MB');
          result = parseOutlineCsv(raw.toString('utf8'));
        } else {
          result = parseCartridge(await readCartridge(temp));
        }
      } finally {
        reading--;
        await rm(temp, { force: true });
      }
    }

    // Previews nobody confirmed can hold megabytes of text; those a day past their hour go when a new one is made.
    await prisma.courseImport.deleteMany({
      where: { tenantId, status: 'PREVIEW', expiresAt: { lt: new Date(Date.now() - 24 * 60 * 60_000) } },
    });
    const row = await prisma.courseImport.create({
      data: {
        tenantId,
        courseId: access.course.id,
        createdById: req.user!.id,
        format: input.format,
        filename,
        planJson: result.plan as unknown as Prisma.InputJsonValue,
        reportJson: result.report as unknown as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + PREVIEW_MINUTES * 60_000),
      },
    });
    await logAuditEvent({
      tenantId,
      userId: req.user!.id,
      action: 'COURSE_IMPORT_PREVIEWED',
      resourceType: 'COURSE',
      resourceId: access.course.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      diffJson: { importId: row.id, format: input.format, filename, counts: result.report.counts },
    });
    return res.status(201).json({ data: importView(row) });
  })
);

/** GET /api/v1/courses/:id/imports/:importId (course staff): a preview as it was made, or an applied import. */
router.get(
  '/courses/:id/imports/:importId',
  route('Failed to load the import', async (req, res) => {
    const access = await requireCourseStaff(req, idSchema.parse(req.params.id));
    const row = await prisma.courseImport.findFirst({
      where: { id: idSchema.parse(req.params.importId), courseId: access.course.id, tenantId: tenantIdOf(req) },
    });
    if (!row) throw new HttpError(404, 'Import not found');
    return res.json({ data: importView(row) });
  })
);

/**
 * POST /api/v1/courses/:id/imports/:importId/confirm (course editors): adds what the preview showed, after the
 * course's existing modules. Works once, within an hour of the preview. A backup version of the course is written
 * first. Audited.
 */
router.post(
  '/courses/:id/imports/:importId/confirm',
  route('Failed to apply the import', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const access = await requireCourseEditor(req, idSchema.parse(req.params.id));
    const row = await prisma.courseImport.findFirst({
      where: { id: idSchema.parse(req.params.importId), courseId: access.course.id, tenantId },
    });
    if (!row) throw new HttpError(404, 'Import not found');
    const applied = await applyPlan(tenantId, access.course.id, row.id, row.planJson as unknown as ImportPlan, { id: req.user!.id });
    await recomputeCourseProgress(access.course.id);
    await logAuditEvent({
      tenantId,
      userId: req.user!.id,
      action: 'COURSE_IMPORT_APPLIED',
      resourceType: 'COURSE',
      resourceId: access.course.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      diffJson: { importId: row.id, format: row.format, ...applied },
    });
    return res.json({ data: { importId: row.id, ...applied } });
  })
);

export default router;
