import { Router, Request } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticateJWT, tenantIdOf } from '../middleware/auth';
import { HttpError, route } from '../lib/http';
import { idSchema, parseBody, parseQuery } from '../lib/validate';
import { canSeeAllCourses, isAdminRole, requireCourseEditor } from '../lib/access';
import { personalDue } from '../lib/deadlines';

// Mounted at /api/v1/calendar. Events are stored as UTC instants; `timezone` is the organiser's
// display zone so clients can render them in local time.

const router = Router();
router.use(authenticateJWT);

const CATEGORIES = ['EXAM', 'LAB', 'LECTURE', 'OFFICE_HOURS', 'DEADLINE'] as const;

const tz = z
  .string()
  .max(64)
  .refine((v) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: v });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown time zone');

const eventShape = {
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).nullable().optional(),
  category: z.enum(CATEGORIES),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  timezone: tz.default('UTC'),
  courseId: idSchema.nullable().optional(),
};
export const createSchema = z.object(eventShape).refine((e) => e.endsAt >= e.startsAt, { message: 'endsAt must not be before startsAt' });
export const updateSchema = z
  .object({
    ...eventShape,
    // No default here: an update that does not mention the time zone must keep the event's own.
    timezone: tz.optional(),
    // An event cannot be moved between courses: any value is rejected.
    courseId: z
      .any()
      .refine((v) => v === undefined, 'courseId cannot be changed')
      .optional(),
  })
  .partial()
  .refine((e) => !e.startsAt || !e.endsAt || e.endsAt >= e.startsAt, { message: 'endsAt must not be before startsAt' });

const rangeQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  courseId: idSchema.optional(),
});

/** Course ids whose events the caller may see: enrolled, assigned, or (admin/auditor) all. */
async function visibleCourseIds(req: Request): Promise<string[] | 'ALL'> {
  const user = req.user!;
  if (canSeeAllCourses(user.role)) return 'ALL';
  const [enrolled, taught] = await Promise.all([
    prisma.enrollment.findMany({
      // As with the course itself: a draft or archived course is not shown to its learners.
      where: { userId: user.id, status: { in: ['ENROLLED', 'IN_PROGRESS', 'COMPLETED'] }, course: { status: 'PUBLISHED' } },
      select: { courseId: true },
    }),
    prisma.courseInstructor.findMany({ where: { userId: user.id }, select: { courseId: true } }),
  ]);
  return [...new Set([...enrolled, ...taught].map((c) => c.courseId))];
}

/** At most this many entries are returned: the soonest ones of the range. */
const MAX_EVENTS = 500;
/** Without a start date the calendar file begins this long ago, so that the limit keeps what is still to come. */
const EXPORT_PAST_MS = 30 * 86_400_000;

async function queryEvents(req: Request, defaultFrom?: (to?: Date) => Date) {
  const { from: asked, to, courseId } = parseQuery(req, rangeQuery);
  const from = asked ?? defaultFrom?.(to);
  const visible = await visibleCourseIds(req);
  if (courseId && visible !== 'ALL' && !visible.includes(courseId)) return { events: [], truncated: false };
  const scope = courseId ? { courseId } : visible === 'ALL' ? {} : { OR: [{ courseId: null }, { courseId: { in: visible } }] };
  const tenantId = tenantIdOf(req);
  const [events, due] = await Promise.all([
    prisma.calendarEvent.findMany({
      where: {
        tenantId,
        ...scope,
        ...(from ? { endsAt: { gte: from } } : {}),
        ...(to ? { startsAt: { lte: to } } : {}),
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: MAX_EVENTS + 1,
    }),
    dueDates(req.user!.id, tenantId, courseId ? [courseId] : visible, from, to),
  ]);
  const all = [
    ...events.map((e) => ({ ...e, source: 'EVENT' as const, itemId: null, extended: false, completed: false })),
    ...due.entries,
  ].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return { events: all.slice(0, MAX_EVENTS), truncated: due.truncated || all.length > MAX_EVENTS };
}

/**
 * Quiz and assignment due dates as calendar entries, worked out on every read so they always match the
 * item and the caller's own extension (no stored copy to keep in step). They are read-only: change the
 * quiz or assignment, not the entry. `completed` is the caller's own state (submitted, or attempts used).
 */
async function dueDates(userId: string, tenantId: string, courseIds: string[] | 'ALL', from?: Date, to?: Date) {
  if (courseIds !== 'ALL' && courseIds.length === 0) return { entries: [], truncated: false };
  const course = courseIds === 'ALL' ? {} : { courseId: { in: courseIds } };
  const inRange = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  const dated = (field: 'dueAt' | 'dueDate') => [
    { [field]: from || to ? inRange : { not: null } },
    { extensions: { some: { userId, dueAt: inRange } } },
  ];
  const [quizzes, assignments] = await Promise.all([
    prisma.quiz.findMany({
      where: { tenantId, ...course, questions: { some: {} }, OR: dated('dueAt') },
      select: {
        id: true,
        title: true,
        courseId: true,
        dueAt: true,
        maxAttempts: true,
        createdAt: true,
        course: { select: { code: true } },
        extensions: { where: { userId }, select: { dueAt: true } },
        submissions: { where: { userId, submittedAt: { not: null } }, select: { id: true } },
      },
      orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
      take: MAX_EVENTS + 1,
    }),
    prisma.assignment.findMany({
      where: { tenantId, ...course, OR: dated('dueDate') },
      select: {
        id: true,
        title: true,
        courseId: true,
        dueDate: true,
        createdAt: true,
        course: { select: { code: true } },
        extensions: { where: { userId }, select: { dueAt: true } },
        submissions: { where: { userId }, select: { id: true } },
      },
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      take: MAX_EVENTS + 1,
    }),
  ]);
  const entry = (
    source: 'QUIZ' | 'ASSIGNMENT',
    item: { id: string; title: string; courseId: string; createdAt: Date; course: { code: string }; extensions: { dueAt: Date }[] },
    courseDue: Date | null,
    completed: boolean
  ) => {
    const at = personalDue(courseDue, item.extensions[0]?.dueAt ?? null);
    if (!at || (from && at < from) || (to && at > to)) return null;
    return {
      id: `${source.toLowerCase()}-${item.id}`,
      tenantId,
      courseId: item.courseId,
      createdById: null,
      title: `${item.course.code}: ${item.title} due`,
      description: null,
      category: source === 'QUIZ' ? 'EXAM' : 'DEADLINE',
      startsAt: at,
      endsAt: at,
      timezone: 'UTC',
      createdAt: item.createdAt,
      source,
      itemId: item.id,
      extended: item.extensions.length > 0 && at.getTime() !== courseDue?.getTime(),
      completed,
    };
  };
  const entries = [
    ...quizzes.map((q) => entry('QUIZ', q, q.dueAt, q.submissions.length >= q.maxAttempts)),
    ...assignments.map((a) => entry('ASSIGNMENT', a, a.dueDate, a.submissions.length > 0)),
  ].filter((e): e is NonNullable<typeof e> => e !== null);
  return { entries, truncated: quizzes.length > MAX_EVENTS || assignments.length > MAX_EVENTS };
}

/** GET /api/v1/calendar/events?from&to&courseId */
router.get(
  '/events',
  route('Failed to load calendar', async (req, res) => {
    const { events, truncated } = await queryEvents(req);
    if (truncated) res.setHeader('X-Export-Truncated', 'true');
    const now = Date.now();
    const next = events.find((e) => e.category !== 'LECTURE' && !e.completed && e.startsAt.getTime() >= now) ?? null;
    return res.json({ data: events, nextDeadline: next });
  })
);

const icsEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsDate = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
/** RFC 5545 line folding: at most 75 octets a line (the space that starts a continuation included), characters kept whole. */
export const fold = (line: string) => {
  let out = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > 75) {
      out += '\r\n ';
      bytes = 1;
    }
    out += ch;
    bytes += size;
  }
  return out;
};

/**
 * GET /api/v1/calendar/export.ics: iCalendar feed of the same events (Google/Outlook/Apple), from 30 days ago unless
 * `from` is given. With more than 500 the soonest are kept and X-Export-Truncated: true is sent.
 */
router.get(
  '/export.ics',
  route('Failed to export calendar', async (req, res) => {
    const { events, truncated } = await queryEvents(
      req,
      (to) => new Date(Math.min(Date.now(), to?.getTime() ?? Infinity) - EXPORT_PAST_MS)
    );
    if (truncated) res.setHeader('X-Export-Truncated', 'true');
    const stamp = icsDate(new Date());
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Enterprise LMS//Calendar//EN',
      'CALSCALE:GREGORIAN',
      ...events.flatMap((e) => [
        'BEGIN:VEVENT',
        `UID:${e.id}@enterprise-lms`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${icsDate(e.startsAt)}`,
        `DTEND:${icsDate(e.endsAt)}`,
        `SUMMARY:${icsEscape(e.title)}`,
        ...(e.description ? [`DESCRIPTION:${icsEscape(e.description)}`] : []),
        `CATEGORIES:${e.category}`,
        'END:VEVENT',
      ]),
      'END:VCALENDAR',
    ];
    res.setHeader('content-type', 'text/calendar; charset=utf-8');
    res.setHeader('content-disposition', 'attachment; filename="lms-calendar.ics"');
    return res.send(lines.map(fold).join('\r\n') + '\r\n');
  })
);

/** POST /api/v1/calendar/events: course editors for their course; admins for any / tenant-wide. */
router.post(
  '/events',
  route('Failed to create event', async (req, res) => {
    const body = parseBody(req, createSchema);
    if (body.courseId) await requireCourseEditor(req, body.courseId);
    else if (!isAdminRole(req.user!.role)) throw new HttpError(403, 'Forbidden: only administrators can create tenant-wide events');

    const event = await prisma.calendarEvent.create({
      data: {
        tenantId: tenantIdOf(req),
        createdById: req.user!.id,
        title: body.title,
        description: body.description ?? null,
        category: body.category,
        startsAt: body.startsAt,
        endsAt: body.endsAt,
        timezone: body.timezone,
        courseId: body.courseId ?? null,
      },
    });
    return res.status(201).json({ data: event });
  })
);

async function ownedEvent(req: Request, id: string) {
  const event = await prisma.calendarEvent.findFirst({ where: { id, tenantId: tenantIdOf(req) } });
  if (!event) throw new HttpError(404, 'Event not found');
  if (event.courseId) await requireCourseEditor(req, event.courseId);
  else if (!isAdminRole(req.user!.role)) throw new HttpError(403, 'Forbidden: only administrators can change tenant-wide events');
  return event;
}

/** PATCH /api/v1/calendar/events/:id */
router.patch(
  '/events/:id',
  route('Failed to update event', async (req, res) => {
    const event = await ownedEvent(req, idSchema.parse(req.params.id));
    const patch = parseBody(req, updateSchema);
    const startsAt = patch.startsAt ?? event.startsAt;
    const endsAt = patch.endsAt ?? event.endsAt;
    if (endsAt < startsAt) throw new HttpError(400, 'endsAt must not be before startsAt');
    const { courseId: _ignored, ...data } = patch;
    const updated = await prisma.calendarEvent.update({ where: { id: event.id }, data });
    return res.json({ data: updated });
  })
);

/** DELETE /api/v1/calendar/events/:id */
router.delete(
  '/events/:id',
  route('Failed to delete event', async (req, res) => {
    const event = await ownedEvent(req, idSchema.parse(req.params.id));
    await prisma.calendarEvent.delete({ where: { id: event.id } });
    return res.status(204).end();
  })
);

export default router;
