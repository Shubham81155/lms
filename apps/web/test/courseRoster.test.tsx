// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AuthProvider } from '@/context/AuthContext';
import { invalidateApiCache } from '@/hooks/useApiData';
import { CourseRoster } from '@/components/CourseRoster';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/teacher' }));

const open = (role: string) => {
  vi.stubGlobal('fetch', async (input: string) => {
    const me = { user: { id: 'u', email: 'a@b.c', firstName: 'Ada', lastName: 'L', role, tenantId: 't' } };
    const body = String(input).startsWith('/api/v1/auth/me') ? me : { data: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  render(
    <AuthProvider>
      <CourseRoster onClose={() => {}} />
    </AuthProvider>
  );
};

beforeEach(() => {
  invalidateApiCache();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('who the learners window says can record a completion', () => {
  it('tells an instructor that they can', async () => {
    open('INSTRUCTOR');
    expect(await screen.findByText(/Only you can record/)).toBeTruthy();
  });

  it('tells a teaching assistant that an instructor or administrator can', async () => {
    open('TEACHING_ASSISTANT');
    expect(await screen.findByText(/Only an instructor or administrator can record/)).toBeTruthy();
    expect(screen.queryByText(/Only you can record/)).toBeNull();
  });
});
