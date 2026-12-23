import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { safeNextPath } from '@/lib/safe-redirect';

afterEach(() => vi.unstubAllGlobals());

describe('middleware', () => {
  it('sends someone who is not signed in to the sign-in page, keeping the whole address they asked for', async () => {
    const res = await middleware(new NextRequest('https://lms.example/teacher?open=grade&id=a%26b'));
    const to = new URL(res.headers.get('location')!);
    expect(to.pathname).toBe('/login');
    expect(to.searchParams.get('next')).toBe('/teacher?open=grade&id=a%26b');
    expect(safeNextPath(to.searchParams.get('next'))).toBe('/teacher?open=grade&id=a%26b');
  });

  it('still refuses when the API cannot be reached', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('down');
    });
    const res = await middleware(new NextRequest('https://lms.example/admin', { headers: { cookie: 'lms_token=x' } }));
    expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
  });
});
