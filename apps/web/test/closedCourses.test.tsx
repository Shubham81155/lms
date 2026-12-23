// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { invalidateApiCache } from '@/hooks/useApiData';
import { MyAssignments } from '@/components/MyAssignments';
import { StudentCourseCard } from '@/components/student/StudentCourseCard';
import type { DisplayCourse } from '@/components/student/types';

const calls: string[] = [];
let onlyClosed = false;
const enrolment = (courseId: string, code: string, status: string) => ({
  id: `e-${courseId}`,
  courseId,
  status: 'IN_PROGRESS',
  progressPercent: 10,
  enrolledAt: '2026-12-01T00:00:00Z',
  course: { id: courseId, code, title: `${code} title`, status, passingGradePercent: 60 },
});

beforeEach(() => {
  calls.length = 0;
  onlyClosed = false;
  invalidateApiCache();
  vi.stubGlobal('fetch', async (input: string) => {
    const url = String(input);
    calls.push(url);
    const data = url.includes('/enrollments/my')
      ? [enrolment('draft', 'DRA1', 'DRAFT'), enrolment('live', 'LIV1', 'PUBLISHED'), enrolment('old', 'OLD1', 'ARCHIVED')].filter(
          (e) => !onlyClosed || e.course.status !== 'PUBLISHED'
        )
      : [];
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('My assignments', () => {
  it.each([undefined, 'draft'])('offers only courses learners can open (asked for: %s)', async (courseId) => {
    render(<MyAssignments onClose={() => {}} courseId={courseId} />);
    await waitFor(() => expect(calls.some((u) => u.includes('/courses/live/assignments'))).toBe(true));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['LIV1 · LIV1 title']);
    expect(calls.some((u) => u.includes('/courses/draft/') || u.includes('/courses/old/'))).toBe(false);
  });

  it('says that no course is open, rather than telling an enrolled learner to enrol', async () => {
    onlyClosed = true;
    render(<MyAssignments onClose={() => {}} />);
    expect(await screen.findByText('None of your courses is open right now.')).toBeTruthy();
  });
});

describe('the course card', () => {
  const course: DisplayCourse = {
    id: 'c',
    enrollmentId: 'e',
    open: true,
    available: true,
    code: 'BIO1',
    title: 'Biology',
    progress: 10,
    status: 'in progress',
    finalGrade: null,
    lessons: { total: 2, completed: 0 },
    nextLesson: { id: 'l', title: 'Cells', moduleTitle: 'One' },
  };
  const no = () => {};
  const show = (available: boolean, extra: Partial<DisplayCourse> = {}) =>
    render(
      <StudentCourseCard
        course={{ ...course, available, ...extra }}
        isLeaving={false}
        leaveBusy={false}
        onOpenHome={no}
        onOpenLesson={no}
        onOpenForum={no}
        onOpenAssignments={no}
        onStartLeave={no}
        onConfirmLeave={no}
        onCancelLeave={no}
        onOpenCertificate={no}
      />
    );

  it('explains a course that is not open instead of offering buttons that fail', () => {
    show(false);
    expect(screen.getByText(/isn't open right now/)).toBeTruthy();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Leave course']);
  });

  it('does not ask a learner to start a course the teacher already recorded as completed', () => {
    show(true, { open: false, status: 'completed', progress: 100 });
    expect(screen.getByText('Course finished')).toBeTruthy();
    expect(screen.queryByText('Start')).toBeNull();
    expect(screen.queryByText(/0 of 2 done/)).toBeNull();
  });

  it('keeps every button while the course is open', () => {
    show(true);
    expect(screen.queryByText(/isn't open right now/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Assignments' })).toBeTruthy();
  });
});
