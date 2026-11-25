import { describe, expect, it } from 'vitest';
import { ApiError } from '@/lib/api';
import { errorMessage } from '@/hooks/useApiData';
import { makeTranslator } from '@/lib/i18n';

describe('errorMessage with a coded API error', () => {
  const hi = makeTranslator('hi');
  const en = makeTranslator('en');

  it('shows Hindi with params filled', () => {
    const e = new ApiError('Maximum attempts (3) reached for this quiz', 400, undefined, 'QUIZ_MAX_ATTEMPTS', { max: 3 });
    const text = errorMessage(e, undefined, hi);
    expect(text).toMatch(/[ऀ-ॿ]/);
    expect(text).toContain('3');
    expect(text).not.toContain('{max}');
  });

  it('shows English for the English locale', () => {
    const e = new ApiError('x', 402, undefined, 'COURSE_LIMIT_REACHED', { limit: 5 });
    expect(errorMessage(e, undefined, en)).toContain('allows 5 courses');
  });

  it('falls back to the English message for an unknown code', () => {
    const e = new ApiError('Something odd', 400, undefined, 'NOT_A_REAL_CODE');
    expect(errorMessage(e, undefined, hi)).toBe('Something odd');
  });

  it('uses the English message when there is no code, or no translator', () => {
    expect(errorMessage(new ApiError('Plain', 500), undefined, hi)).toBe('Plain');
    expect(errorMessage(new ApiError('Coded', 400, undefined, 'NOT_FOUND'))).toBe('Coded');
  });
});
