import { Router } from 'express';
import { prisma, runInTenantTransaction } from '../lib/prisma';
import { route } from '../lib/http';
import { isAdminRole } from '../lib/access';
import { computeAtRisk } from '../lib/risk';
import { BLOOM_ORDER, bloomsMastery } from '../lib/bloom';
import { authenticateJWT, requireRole, tenantIdOf } from '../middleware/auth';

const router = Router();

/**
 * Points awarded and possible per question, over every graded answer in finished attempts (answers still waiting
 * for a grader are left out). Added up in the database: loading every learner's answers to do it here would hold
 * up all other requests in a large organisation.
 */
function questionTotals(tenantId: string, courseIds: string[]) {
  return runInTenantTransaction(
    tenantId,
    (tx) => tx.$queryRaw<{ id: string; attempts: number; awarded: number; possible: number }[]>`
      SELECT qq."id", count(*)::int AS "attempts",
             sum((g.value->>'awardedPoints')::float8) AS "awarded",
             sum((g.value->>'maxPoints')::float8) AS "possible"
      FROM "Quiz" q
      JOIN "QuizSubmission" s ON s."quizId" = q."id" AND s."submittedAt" IS NOT NULL
      CROSS JOIN LATERAL jsonb_each(
        CASE WHEN jsonb_typeof(s."answersJson"->'grading') = 'object' THEN s."answersJson"->'grading' ELSE '{}'::jsonb END
      ) AS g(key, value)
      JOIN "QuizQuestion" qq ON qq."id" = g.key AND qq."quizId" = q."id"
      WHERE q."tenantId" = ${tenantId} AND q."courseId" = ANY(${courseIds})
        AND jsonb_typeof(g.value->'awardedPoints') = 'number'
        AND jsonb_typeof(g.value->'maxPoints') = 'number'
        AND (g.value->>'maxPoints')::float8 > 0
        AND COALESCE(g.value->>'needsManualGrading', 'false') <> 'true'
      GROUP BY qq."id"`,
    { timeout: 30_000 }
  );
}

/**
 * GET /api/v1/analytics/cohort
 * Faculty analytics computed from live data: enrolment / completion metrics, assessment item
 * analysis and early-warning learners. Instructors and assistants see only the courses they are
 * assigned to; admins see the whole tenant.
 */
router.get(
  '/cohort',
  authenticateJWT,
  requireRole('INSTRUCTOR', 'TEACHING_ASSISTANT', 'TENANT_ADMIN', 'SUPER_ADMIN'),
  route('Failed to retrieve cohort analytics', async (req, res) => {
    const tenantId = tenantIdOf(req);
    const user = req.user!;
    const courseWhere = isAdminRole(user.role) ? { tenantId } : { tenantId, instructors: { some: { userId: user.id } } };
    const courses = await prisma.course.findMany({ where: courseWhere, select: { id: true } });
    const courseIds = courses.map((c) => c.id);
    const inCourses = { tenantId, courseId: { in: courseIds } };

    const weekAgo = new Date(Date.now() - 7 * 86_400_000);
    const [totalEnrollments, completed, enrollments, active, questions, totals] = await Promise.all([
      prisma.enrollment.count({ where: inCourses }),
      prisma.enrollment.count({ where: { ...inCourses, status: 'COMPLETED' } }),
      prisma.enrollment.findMany({ where: inCourses, select: { userId: true, progressPercent: true, finalGrade: true } }),
      prisma.xapiStatement.groupBy({ by: ['actorUserId'], where: { tenantId, timestamp: { gte: weekAgo }, actorUserId: { not: null } } }),
      prisma.quizQuestion.findMany({
        where: { quiz: { courseId: { in: courseIds } } },
        select: { id: true, questionText: true, questionType: true, bloomLevel: true },
      }),
      questionTotals(tenantId, courseIds),
    ]);

    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const grades = enrollments.filter((e) => e.finalGrade !== null).map((e) => e.finalGrade as number);

    // For course staff, only their own learners count as active; administrators see everyone.
    const learners = new Set(enrollments.map((e) => e.userId));
    const activeThisWeek = isAdminRole(user.role) ? active.length : active.filter((a) => learners.has(a.actorUserId!)).length;
    const totalsOf = new Map(totals.map((t) => [t.id, t]));

    // Item analysis: share of awarded points per question across all graded attempts.
    const itemAnalysis = questions
      .map((question) => {
        const t = totalsOf.get(question.id);
        if (!t) return null;
        const pct = (t.awarded / t.possible) * 100;
        return {
          questionId: question.id,
          concept: question.questionText.slice(0, 120),
          questionType: question.questionType,
          attempts: t.attempts,
          averageScorePercent: Math.round(pct),
          status: pct < 55 ? 'FLAGGED_HIGH_DIFFICULTY' : pct < 70 ? 'ATTENTION_NEEDED' : 'NORMAL',
          recommendation:
            pct < 55
              ? 'Review this topic in class; most learners missed it'
              : pct < 70
                ? 'Consider reinforcing this concept'
                : 'Strong cohort comprehension',
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.averageScorePercent - b.averageScorePercent)
      .slice(0, 20);

    const mastery = BLOOM_ORDER.flatMap((level) => {
      const rows = questions.filter((q) => q.bloomLevel === level).flatMap((q) => totalsOf.get(q.id) ?? []);
      const possible = rows.reduce((a, r) => a + r.possible, 0);
      return possible > 0 ? [{ level, score: Math.round((rows.reduce((a, r) => a + r.awarded, 0) / possible) * 100) }] : [];
    });

    return res.json({
      tenantId,
      metrics: {
        totalEnrolled: totalEnrollments,
        activeThisWeek,
        averageProgress: parseFloat(avg(enrollments.map((e) => e.progressPercent)).toFixed(1)),
        completionRate: totalEnrollments > 0 ? Math.round((completed / totalEnrollments) * 100) : 0,
        averageGrade: parseFloat(avg(grades).toFixed(1)),
        // Kept for older clients; the LMS grades on a percentage scale, not a GPA.
        averageGpa: parseFloat(((avg(grades) / 100) * 4).toFixed(2)),
      },
      atRiskLearners: await computeAtRisk(tenantId, courseIds),
      itemAnalysis,
      bloomsMastery: mastery,
    });
  })
);

/**
 * GET /api/v1/analytics/mastery
 * The caller's own Bloom's-taxonomy profile, from their graded answers to tagged quiz questions.
 */
router.get(
  '/mastery',
  authenticateJWT,
  route('Failed to load mastery', async (req, res) => {
    const userId = req.user!.id;
    const quizzes = await prisma.quiz.findMany({
      where: {
        tenantId: tenantIdOf(req),
        questions: { some: { bloomLevel: { not: null } } },
        submissions: { some: { userId, submittedAt: { not: null } } },
      },
      select: {
        questions: { select: { id: true, bloomLevel: true } },
        submissions: { where: { userId, submittedAt: { not: null } }, select: { answersJson: true } },
      },
    });
    return res.json({ data: bloomsMastery(quizzes) });
  })
);

export default router;
