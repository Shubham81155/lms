import { prisma } from './prisma';

/**
 * Sends a learner's course grade back to DRAFT because work behind it was graded again, so a figure that is
 * waiting for approval or already approved cannot silently go stale. True when there was one to reopen.
 */
export async function reopenCourseGrade(courseId: string, userId: string, from: ('SUBMITTED' | 'APPROVED')[]): Promise<boolean> {
  const r = await prisma.courseGrade.updateMany({
    where: { courseId, userId, status: { in: from } },
    data: { status: 'DRAFT', approvedById: null, approvedAt: null, submittedById: null },
  });
  return r.count > 0;
}
