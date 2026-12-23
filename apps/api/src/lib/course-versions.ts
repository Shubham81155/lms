import { CourseStatus, Prisma, ContentType } from '@enterprise-lms/database';
import { prisma, runInTenantTransaction } from './prisma';
import { HttpError } from './http';
import { recomputeCourseProgress } from './course-progress';
import { logger } from './logger';

type Tx = Prisma.TransactionClient;

export type VersionKind = 'PUBLISH' | 'MANUAL' | 'PRE_RESTORE' | 'PRE_IMPORT';

/** Manual saves are capped so a course cannot grow an unbounded history; automatic ones are always written. */
export const MAX_MANUAL_VERSIONS = 200;

export interface SnapshotLesson {
  id: string;
  title: string;
  orderIndex: number;
  contentType: ContentType;
  bodyContent: string | null;
  mediaUrl: string | null;
  scormPackageId: string | null;
  ltiToolLaunchUrl: string | null;
  estimatedMinutes: number;
}
export interface SnapshotModule {
  id: string;
  title: string;
  orderIndex: number;
  isLocked: boolean;
  lessons: SnapshotLesson[];
}
export interface Snapshot {
  schema: 1;
  course: {
    title: string;
    description: string | null;
    syllabus: string | null;
    thumbnailUrl: string | null;
    passingGradePercent: number;
  };
  modules: SnapshotModule[];
  /** Listed for the diff only: quizzes and assignments have learner work attached, so a restore never touches them. */
  quizzes: { id: string; title: string; questionCount: number }[];
  assignments: { id: string; title: string; maxPoints: number }[];
}

const COURSE_FIELDS = ['title', 'description', 'syllabus', 'thumbnailUrl', 'passingGradePercent'] as const;
const MODULE_FIELDS = ['title', 'isLocked'] as const;
const LESSON_FIELDS = [
  'title',
  'contentType',
  'bodyContent',
  'mediaUrl',
  'scormPackageId',
  'ltiToolLaunchUrl',
  'estimatedMinutes',
] as const;

/** Reads the course's current structure and content (inside a transaction when `db` is a transaction client). */
export async function snapshotCourse(db: Tx | typeof prisma, courseId: string): Promise<Snapshot> {
  const course = await db.course.findFirst({
    where: { id: courseId },
    include: {
      modules: { orderBy: { orderIndex: 'asc' }, include: { lessons: { orderBy: { orderIndex: 'asc' } } } },
      quizzes: { select: { id: true, title: true, _count: { select: { questions: true } } }, orderBy: { createdAt: 'asc' } },
      assignments: { select: { id: true, title: true, maxPoints: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!course) throw new HttpError(404, 'Course not found');
  return {
    schema: 1,
    course: {
      title: course.title,
      description: course.description,
      syllabus: course.syllabus,
      thumbnailUrl: course.thumbnailUrl,
      passingGradePercent: course.passingGradePercent,
    },
    modules: course.modules.map((m) => ({
      id: m.id,
      title: m.title,
      orderIndex: m.orderIndex,
      isLocked: m.isLocked,
      lessons: m.lessons.map((l) => ({
        id: l.id,
        title: l.title,
        orderIndex: l.orderIndex,
        contentType: l.contentType,
        bodyContent: l.bodyContent,
        mediaUrl: l.mediaUrl,
        scormPackageId: l.scormPackageId,
        ltiToolLaunchUrl: l.ltiToolLaunchUrl,
        estimatedMinutes: l.estimatedMinutes,
      })),
    })),
    quizzes: course.quizzes.map((q) => ({ id: q.id, title: q.title, questionCount: q._count.questions })),
    assignments: course.assignments.map((a) => ({ id: a.id, title: a.title, maxPoints: a.maxPoints })),
  };
}

/** Writes a version from the course as it is now. Version numbers count up per course. */
export async function writeVersion(
  db: Tx,
  input: { tenantId: string; courseId: string; kind: VersionKind; createdById: string | null; label?: string | null }
) {
  const snapshot = await snapshotCourse(db, input.courseId);
  const last = await db.courseVersion.aggregate({ where: { courseId: input.courseId }, _max: { versionNumber: true } });
  return db.courseVersion.create({
    data: {
      tenantId: input.tenantId,
      courseId: input.courseId,
      versionNumber: (last._max.versionNumber ?? 0) + 1,
      kind: input.kind,
      label: input.label?.trim() || null,
      createdById: input.createdById,
      snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
      moduleCount: snapshot.modules.length,
      lessonCount: snapshot.modules.reduce((n, m) => n + m.lessons.length, 0),
    },
  });
}

/** Writes a version in its own transaction; a concurrent writer taking the same number is retried once. */
export async function saveVersion(input: Parameters<typeof writeVersion>[1]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await runInTenantTransaction(input.tenantId, (tx) => writeVersion(tx, input));
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002' && attempt === 0) continue;
      throw e;
    }
  }
}

/** The version written when a course is published. A failure is logged, not raised: publishing must not fail on it. */
export async function saveVersionOnPublish(tenantId: string, courseId: string, userId: string | null) {
  try {
    await saveVersion({ tenantId, courseId, kind: 'PUBLISH', createdById: userId });
  } catch (err) {
    logger.error({ err, courseId }, 'Could not save a version when publishing the course');
  }
}

export const versionView = (v: {
  id: string;
  versionNumber: number;
  kind: string;
  label: string | null;
  createdById: string | null;
  moduleCount: number;
  lessonCount: number;
  createdAt: Date;
}) => ({
  id: v.id,
  versionNumber: v.versionNumber,
  kind: v.kind,
  label: v.label,
  createdById: v.createdById,
  moduleCount: v.moduleCount,
  lessonCount: v.lessonCount,
  createdAt: v.createdAt,
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

const MAX_DIFF_ITEMS = 200;

export interface VersionDiff {
  course: { changed: string[] };
  modules: {
    added: { id: string; title: string }[];
    removed: { id: string; title: string }[];
    changed: { id: string; title: string; fields: string[] }[];
  };
  lessons: {
    added: { id: string; title: string; module: string }[];
    removed: { id: string; title: string; module: string }[];
    changed: { id: string; title: string; module: string; fields: string[] }[];
  };
  quizzes: { added: number; removed: number };
  assignments: { added: number; removed: number };
  summary: {
    courseFieldsChanged: number;
    modulesAdded: number;
    modulesRemoved: number;
    modulesChanged: number;
    lessonsAdded: number;
    lessonsRemoved: number;
    lessonsChanged: number;
  };
  /** True when a list above was cut at 200 entries (the summary counts are exact). */
  truncated: boolean;
}

const differing = <T extends object>(a: T, b: T, fields: readonly (keyof T)[]) =>
  fields.filter((f) => (a[f] ?? null) !== (b[f] ?? null)).map(String);

/** What changed going from `from` to `to`: settings, modules and lessons (matched by id), and quiz / assignment counts. */
export function diffSnapshots(from: Snapshot, to: Snapshot): VersionDiff {
  const fromModules = new Map(from.modules.map((m) => [m.id, m]));
  const toModules = new Map(to.modules.map((m) => [m.id, m]));
  const fromLessons = new Map(from.modules.flatMap((m) => m.lessons.map((l) => [l.id, { l, module: m }] as const)));
  const toLessons = new Map(to.modules.flatMap((m) => m.lessons.map((l) => [l.id, { l, module: m }] as const)));

  const modules: VersionDiff['modules'] = { added: [], removed: [], changed: [] };
  for (const m of to.modules) {
    const old = fromModules.get(m.id);
    if (!old) modules.added.push({ id: m.id, title: m.title });
    else {
      const fields = differing(old, m, MODULE_FIELDS);
      if (old.orderIndex !== m.orderIndex || from.modules.indexOf(old) !== to.modules.indexOf(m)) fields.push('position');
      if (fields.length) modules.changed.push({ id: m.id, title: m.title, fields });
    }
  }
  for (const m of from.modules) if (!toModules.has(m.id)) modules.removed.push({ id: m.id, title: m.title });

  const lessons: VersionDiff['lessons'] = { added: [], removed: [], changed: [] };
  for (const [id, { l, module }] of toLessons) {
    const old = fromLessons.get(id);
    if (!old) lessons.added.push({ id, title: l.title, module: module.title });
    else {
      const fields = differing(old.l, l, LESSON_FIELDS);
      if (old.module.id !== module.id) fields.push('module');
      else if (old.module.lessons.indexOf(old.l) !== module.lessons.indexOf(l)) fields.push('position');
      if (fields.length) lessons.changed.push({ id, title: l.title, module: module.title, fields });
    }
  }
  for (const [id, { l, module }] of fromLessons) if (!toLessons.has(id)) lessons.removed.push({ id, title: l.title, module: module.title });

  const count = (a: { id: string }[], b: { id: string }[]) => {
    const A = new Set(a.map((x) => x.id));
    const B = new Set(b.map((x) => x.id));
    return { added: [...B].filter((x) => !A.has(x)).length, removed: [...A].filter((x) => !B.has(x)).length };
  };
  const courseChanged = differing(from.course, to.course, COURSE_FIELDS);
  const summary = {
    courseFieldsChanged: courseChanged.length,
    modulesAdded: modules.added.length,
    modulesRemoved: modules.removed.length,
    modulesChanged: modules.changed.length,
    lessonsAdded: lessons.added.length,
    lessonsRemoved: lessons.removed.length,
    lessonsChanged: lessons.changed.length,
  };
  const cut = <T>(list: T[]) => list.slice(0, MAX_DIFF_ITEMS);
  const truncated = [modules.added, modules.removed, modules.changed, lessons.added, lessons.removed, lessons.changed].some(
    (l) => l.length > MAX_DIFF_ITEMS
  );
  return {
    course: { changed: courseChanged },
    modules: { added: cut(modules.added), removed: cut(modules.removed), changed: cut(modules.changed) },
    lessons: { added: cut(lessons.added), removed: cut(lessons.removed), changed: cut(lessons.changed) },
    quizzes: count(from.quizzes, to.quizzes),
    assignments: count(from.assignments, to.assignments),
    summary,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export interface RestoreResult {
  restoredVersionId: string;
  /** The version written first, holding the course as it was just before the restore (restore it to undo). */
  backupVersionId: string;
  backupVersionNumber: number;
  modules: number;
  lessons: number;
  /** Lessons that are not in the restored version but were kept because learners have finished them. */
  keptLessonsWithProgress: number;
  removedLessons: number;
  removedModules: number;
  courseStatus: CourseStatus;
  statusChanged: boolean;
}

const isSnapshot = (s: unknown): s is Snapshot =>
  !!s && typeof s === 'object' && (s as Snapshot).schema === 1 && Array.isArray((s as Snapshot).modules);

/**
 * Makes the course's settings, modules and lessons match a saved version. Nothing learners did is lost:
 * lessons are matched by id and updated in place, so their progress stays; a lesson that is not in the
 * version but that learners have finished is kept (at the end of its module) and reported. Quizzes and
 * assignments are never touched. The course goes back to DRAFT so the restored content is reviewed and
 * published again (which writes a new version). A backup version of the current state is written first.
 */
export async function restoreVersion(tenantId: string, courseId: string, versionId: string, actor: { id: string }): Promise<RestoreResult> {
  const version = await prisma.courseVersion.findFirst({ where: { id: versionId, courseId, tenantId } });
  if (!version) throw new HttpError(404, 'Version not found');
  if (!isSnapshot(version.snapshotJson)) throw new HttpError(409, 'This version was saved in a format this server cannot restore');
  const snap = version.snapshotJson;

  const result = await runInTenantTransaction(
    tenantId,
    async (tx) => {
      const course = await tx.course.findFirst({ where: { id: courseId, tenantId }, select: { id: true, status: true } });
      if (!course) throw new HttpError(404, 'Course not found');
      const backup = await writeVersion(tx, { tenantId, courseId, kind: 'PRE_RESTORE', createdById: actor.id });

      const existingModules = await tx.module.findMany({
        where: { courseId },
        include: { lessons: { select: { id: true, moduleId: true } } },
      });
      const moduleById = new Map(existingModules.map((m) => [m.id, m]));
      const existingLessonIds = new Set(existingModules.flatMap((m) => m.lessons.map((l) => l.id)));
      const progressed = new Set(
        (await tx.lessonProgress.findMany({ where: { courseId }, select: { lessonId: true }, distinct: ['lessonId'] })).map(
          (p) => p.lessonId
        )
      );
      const snapLessonIds = new Set(snap.modules.flatMap((m) => m.lessons.map((l) => l.id)));
      const validPackages = new Set((await tx.scormPackage.findMany({ where: { courseId }, select: { id: true } })).map((p) => p.id));
      // Lessons of a course copied before copies got their own packages play the original course's.
      for (const l of await tx.lesson.findMany({
        where: { module: { courseId }, scormPackageId: { not: null } },
        select: { scormPackageId: true },
      }))
        validPackages.add(l.scormPackageId!);
      // Ids that belong to some other course must not be reused.
      const foreignModules = new Set(
        (
          await tx.module.findMany({
            where: { id: { in: snap.modules.map((m) => m.id) }, courseId: { not: courseId } },
            select: { id: true },
          })
        ).map((m) => m.id)
      );
      const foreignLessons = new Set(
        (
          await tx.lesson.findMany({
            where: { id: { in: [...snapLessonIds] }, module: { courseId: { not: courseId } } },
            select: { id: true },
          })
        ).map((l) => l.id)
      );

      const actualModuleId = new Map<string, string>();
      let lessons = 0;
      for (const m of snap.modules) {
        if (moduleById.has(m.id)) {
          await tx.module.update({ where: { id: m.id }, data: { title: m.title, orderIndex: m.orderIndex, isLocked: m.isLocked } });
          actualModuleId.set(m.id, m.id);
        } else {
          const created = await tx.module.create({
            data: {
              ...(foreignModules.has(m.id) ? {} : { id: m.id }),
              courseId,
              title: m.title,
              orderIndex: m.orderIndex,
              isLocked: m.isLocked,
            },
          });
          actualModuleId.set(m.id, created.id);
        }
      }
      for (const m of snap.modules) {
        for (const l of m.lessons) {
          const data = {
            moduleId: actualModuleId.get(m.id)!,
            title: l.title,
            orderIndex: l.orderIndex,
            contentType: l.contentType,
            bodyContent: l.bodyContent,
            mediaUrl: l.mediaUrl,
            scormPackageId: l.scormPackageId && validPackages.has(l.scormPackageId) ? l.scormPackageId : null,
            ltiToolLaunchUrl: l.ltiToolLaunchUrl,
            estimatedMinutes: l.estimatedMinutes,
          };
          if (existingLessonIds.has(l.id)) await tx.lesson.update({ where: { id: l.id }, data });
          else await tx.lesson.create({ data: { ...data, ...(foreignLessons.has(l.id) ? {} : { id: l.id }) } });
          lessons++;
        }
      }

      // Lessons the version does not have: delete unless learners have progress on them.
      let kept = 0;
      let removedLessons = 0;
      const keptModules = new Set<string>();
      let tail = 10_000;
      for (const m of existingModules) {
        for (const l of m.lessons) {
          if (snapLessonIds.has(l.id)) continue;
          if (progressed.has(l.id)) {
            kept++;
            keptModules.add(m.id);
            await tx.lesson.update({ where: { id: l.id }, data: { orderIndex: tail++ } });
          } else {
            await tx.lesson.delete({ where: { id: l.id } });
            removedLessons++;
          }
        }
      }
      let removedModules = 0;
      let moduleTail = 10_000;
      for (const m of existingModules) {
        if (actualModuleId.has(m.id)) continue;
        if (keptModules.has(m.id)) await tx.module.update({ where: { id: m.id }, data: { orderIndex: moduleTail++ } });
        else {
          await tx.module.delete({ where: { id: m.id } });
          removedModules++;
        }
      }

      const statusChanged = course.status === CourseStatus.PUBLISHED;
      const updated = await tx.course.update({
        where: { id: courseId },
        data: {
          title: snap.course.title,
          description: snap.course.description,
          syllabus: snap.course.syllabus,
          thumbnailUrl: snap.course.thumbnailUrl,
          passingGradePercent: snap.course.passingGradePercent,
          ...(statusChanged ? { status: CourseStatus.DRAFT, reviewStatus: null, reviewNote: null } : {}),
        },
        select: { status: true },
      });
      return {
        restoredVersionId: version.id,
        backupVersionId: backup.id,
        backupVersionNumber: backup.versionNumber,
        modules: snap.modules.length,
        lessons,
        keptLessonsWithProgress: kept,
        removedLessons,
        removedModules,
        courseStatus: updated.status,
        statusChanged,
      };
    },
    { timeout: 60_000, maxWait: 10_000 }
  );
  await recomputeCourseProgress(courseId);
  return result;
}
