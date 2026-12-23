import { EnrollmentStatus } from '@enterprise-lms/database';
import { prisma } from './prisma';
import { progressFromLessons } from './lesson-progress';

/**
 * Re-derives progress after a course's lessons are added or removed. Only live enrollments of learners
 * who track progress by lesson (they have at least one finished lesson) are touched: a percentage an
 * instructor set by hand, or a finished or failed result, is left alone.
 *
 * This never completes anyone, even when the lessons left are all finished: lessons are often removed to be
 * replaced, and a certificate cannot be taken back quietly. Such a learner completes the next time they open the
 * course (GET /courses/:id/progress) or finish a lesson, or when their grade is approved.
 */
export async function recomputeCourseProgress(courseId: string): Promise<void> {
  const [totalLessons, finished] = await Promise.all([
    prisma.lesson.count({ where: { module: { courseId } } }),
    prisma.lessonProgress.groupBy({ by: ['userId'], where: { courseId }, _count: { _all: true } }),
  ]);

  const byPercent = new Map<number, string[]>();
  for (const row of finished) {
    const percent = progressFromLessons(row._count._all, totalLessons);
    const users = byPercent.get(percent);
    if (users) users.push(row.userId);
    else byPercent.set(percent, [row.userId]);
  }
  // At most 101 statements, however many learners there are.
  for (const [progressPercent, userIds] of byPercent) {
    await prisma.enrollment.updateMany({
      where: { courseId, userId: { in: userIds }, status: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.IN_PROGRESS] } },
      data: { progressPercent },
    });
  }
}
