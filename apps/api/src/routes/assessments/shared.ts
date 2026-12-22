import { createHash } from 'crypto';
import { Request } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { tenantIdOf } from '../../middleware/auth';
import { HttpError } from '../../lib/http';
import { idSchema, paginationShape } from '../../lib/validate';
import { CourseAccess, canSeeAllCourses } from '../../lib/access';

/** Extra seconds allowed beyond a quiz's time limit, to absorb network latency. */
export const TIME_LIMIT_GRACE_SECONDS = 30;

/** When the time a learner is given runs out. This is what they are shown; submits are accepted a little longer. */
export const attemptDeadline = (startedAt: Date, timeLimitMins: number | null) =>
  timeLimitMins ? new Date(startedAt.getTime() + timeLimitMins * 60_000) : null;

/** Whether an attempt is past its time limit and the grace period, so it can no longer be submitted. */
export function attemptExpired(startedAt: Date, timeLimitMins: number | null, now = new Date()): boolean {
  const deadline = attemptDeadline(startedAt, timeLimitMins);
  return !!deadline && deadline.getTime() + TIME_LIMIT_GRACE_SECONDS * 1000 < now.getTime();
}

/** The learner's attempt that is still under way, if any. */
export async function openAttempt(quiz: { id: string; timeLimitMins: number | null }, userId: string) {
  const open = await prisma.quizSubmission.findFirst({ where: { quizId: quiz.id, userId, submittedAt: null } });
  return open && !attemptExpired(open.startedAt, quiz.timeLimitMins) ? open : null;
}

export const submissionListQuery = z.object({ ...paginationShape, userId: idSchema.optional() });

export interface QuizQuestionOption {
  id?: string;
  text?: string;
  isCorrect?: boolean;
}

export interface StoredGradingEntry {
  awardedPoints: number;
  maxPoints: number;
  isCorrect: boolean | null;
  needsManualGrading: boolean;
  gradedBy?: string;
  gradedAt?: string;
}

export interface StoredQuizAnswers {
  submittedAnswers?: Record<string, unknown>;
  grading?: Record<string, StoredGradingEntry>;
  pendingManual?: string[];
}

export function parseQuestionOptions(raw: unknown): QuizQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((o) => (typeof o === 'object' && o !== null ? (o as QuizQuestionOption) : {}));
}

export function parseStoredAnswers(raw: unknown): StoredQuizAnswers {
  if (typeof raw !== 'object' || raw === null) return {};
  return raw as StoredQuizAnswers;
}

export async function loadQuiz(req: Request, quizId: string) {
  const quiz = await prisma.quiz.findFirst({
    where: { id: quizId, tenantId: tenantIdOf(req) },
    include: { questions: { orderBy: { orderIndex: 'asc' } } },
  });
  if (!quiz) throw new HttpError(404, 'Quiz not found');
  return quiz;
}

export async function loadAssignment(req: Request, assignmentId: string) {
  const assignment = await prisma.assignment.findFirst({ where: { id: assignmentId, tenantId: tenantIdOf(req) } });
  if (!assignment) throw new HttpError(404, 'Assignment not found');
  return assignment;
}

/** Learners (and anyone who is neither staff nor an auditor) must not see answer keys. */
export const seesAnswerKeys = (req: Request, access: CourseAccess) => access.isStaff || canSeeAllCourses(req.user!.role);

export function assertCanTake(access: CourseAccess) {
  if (access.isStaff || !access.isEnrolled || access.course.status !== 'PUBLISHED') {
    throw new HttpError(403, 'Forbidden: you must be an enrolled learner in a published course');
  }
}

/**
 * A random-looking order that is always the same for one seed, so a learner who continues an attempt finds every
 * question where it was. A question added or removed meanwhile does not move the others.
 */
export const shuffledFor = <T extends { id: string }>(seed: string, items: T[]): T[] => {
  const rank = new Map(items.map((i) => [i.id, createHash('sha256').update(`${seed}:${i.id}`).digest('hex')]));
  return [...items].sort((a, b) => (rank.get(a.id)! < rank.get(b.id)! ? -1 : 1));
};
