// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { api } from '@/lib/api';
import { fetchAllPages } from '@/hooks/useApiData';
import { QuizTaker } from '@/components/QuizTaker';
import { clearDrafts, loadDraft, saveDraft } from '@/lib/quiz';

const question = { id: 'q1', questionText: 'Capital of France?', questionType: 'SHORT_ANSWER', points: 1 };
const quiz = {
  id: 'z',
  title: 'Exam',
  timeLimitMins: 10,
  maxAttempts: 1,
  passingPercent: 50,
  requireProctoring: false,
  questionCount: 1,
  attemptsRemaining: 0,
  hasOpenAttempt: true,
  questions: [] as object[],
};
const result = {
  submissionId: 'sub',
  score: 1,
  maxScore: 1,
  percentage: 100,
  passed: true,
  attemptsRemaining: 0,
  pendingManualGrading: false,
};

/** The server's clock is an hour behind this computer's; `left` is the time on it until the limit. */
const attempt = (left: number) => {
  const server = Date.now() - 3_600_000;
  return {
    submissionId: 'sub',
    resumed: true,
    serverTime: new Date(server).toISOString(),
    expiresAt: new Date(server + left).toISOString(),
  };
};
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(left: number) {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce({ data: quiz })
    .mockResolvedValue({ data: { ...quiz, questions: [question] } });
  const post = vi
    .spyOn(api, 'post')
    .mockImplementation(async (path) => ({ data: path.endsWith('/start') ? attempt(left) : result }) as never);
  render(<QuizTaker quizId="z" onClose={() => {}} />);
  await flush();
  fireEvent.click(screen.getByRole('button', { name: 'Continue your attempt' }));
  await flush();
  return { get, post };
}

describe('QuizTaker', () => {
  it('continues the only attempt with the answers given before a reload, on the server clock', async () => {
    saveDraft('sub', { q1: 'Par' });
    const { post } = await open(5 * 60_000);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('Par');
    expect(document.body.textContent).toMatch(/0?5:00/);
    fireEvent.change(input, { target: { value: 'Paris' } });
    expect(loadDraft('sub')).toEqual({ q1: 'Paris' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('submits by itself when the time runs out, tries again after a failure, and then forgets the answers', async () => {
    saveDraft('sub', { q1: 'Paris' });
    const { post } = await open(2000);
    post.mockRejectedValueOnce(new Error('offline'));
    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
    expect(post).toHaveBeenCalledTimes(2);
    expect(loadDraft('sub')).toEqual({ q1: 'Paris' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(6000)));
    expect(post).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenLastCalledWith('/api/v1/quizzes/z/submit', { answers: { q1: 'Paris' } });
    expect(document.body.textContent).toContain('100%');
    expect(loadDraft('sub')).toEqual({});
  });
});

describe('drafts and lists', () => {
  it('signing out forgets every draft and nothing else', () => {
    saveDraft('a', { q: '1' });
    saveDraft('b', { q: '2' });
    localStorage.setItem('theme', 'dark');
    clearDrafts();
    expect([loadDraft('a'), loadDraft('b'), localStorage.getItem('theme')]).toEqual([{}, {}, 'dark']);
  });

  it('fetchAllPages joins every page and drops rows seen twice', async () => {
    vi.spyOn(api, 'get')
      .mockResolvedValueOnce({ data: [{ id: '1' }, { id: '2' }], pagination: { total: 3, totalPages: 2 } })
      .mockResolvedValueOnce({ data: [{ id: '2' }, { id: '3' }], pagination: { total: 3, totalPages: 2 } });
    const all = await fetchAllPages<{ id: string }>('/x');
    expect(all.data.map((r) => r.id)).toEqual(['1', '2', '3']);
  });
});
