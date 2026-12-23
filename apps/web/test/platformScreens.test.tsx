// @vitest-environment jsdom
import React, { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from '@/context/AuthContext';
import { invalidateApiCache } from '@/hooks/useApiData';
import { useUrlToken } from '@/hooks/useUrlToken';
import { OperatorsPanel } from '@/components/platform/OperatorsPanel';
import { OrganisationsPanel } from '@/components/platform/OrganisationsPanel';
import { PlansPanel } from '@/components/platform/PlansPanel';
import { trialDaysInput } from '@/components/platform/TrialControls';

const push = vi.fn();
const router = { push, replace: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/login' }));

type Reply = { status?: number; body: unknown } | 'offline';
const calls: { method: string; url: string; body: unknown }[] = [];
let replies: Record<string, Reply> = {};

const org = {
  id: 'o1',
  slug: 'north',
  name: 'North College',
  customDomain: null,
  pendingCustomDomain: null,
  tier: 'STARTER',
  status: 'ACTIVE',
  seatQuota: 500,
  seatsUsed: 12,
  features: {},
  overrides: {},
};

beforeEach(() => {
  calls.length = 0;
  replies = {};
  push.mockClear();
  invalidateApiCache();
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const reply = replies[`${method} ${url.split('?')[0]}`] ?? { body: { data: [] } };
    if (reply === 'offline') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const sent = (method: string) => calls.filter((c) => c.method === method);

describe('signing out', () => {
  const me = { user: { id: 'u', email: 'a@b.c', firstName: 'Ada', lastName: 'L', role: 'STUDENT', tenantId: 't' } };
  const Who = () => {
    const { user, logout } = useAuth();
    return (
      <button type="button" onClick={() => logout()}>
        {user ? user.name : 'nobody'}
      </button>
    );
  };
  const open = async (logout: Reply) => {
    replies = { 'GET /api/v1/auth/me': { body: me }, 'POST /api/v1/auth/logout': logout };
    render(
      <AuthProvider>
        <Who />
      </AuthProvider>
    );
    fireEvent.click(await screen.findByText('Ada L'));
  };

  it.each<[string, Reply]>([
    ['the server cannot be reached', 'offline'],
    ['the server fails', { status: 503, body: { error: 'down' } }],
  ])('keeps the person signed in, with a message, when %s', async (_name, reply) => {
    await open(reply);
    expect((await screen.findByRole('alert')).textContent).toContain('still signed in');
    expect(screen.getByText('Ada L')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it.each<[string, Reply]>([
    ['it worked', { body: { message: 'ok' } }],
    ['the session was already over', { status: 401, body: { error: 'Unauthorized' } }],
  ])('leaves for the sign-in page when %s', async (_name, reply) => {
    await open(reply);
    await waitFor(() => expect(push).toHaveBeenCalledWith('/login'));
    expect(screen.getByText('nobody')).toBeTruthy();
  });
});

describe('useUrlToken', () => {
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('takes the token out of the address, keeps the rest, and survives strict mode and a reload', async () => {
    window.history.replaceState(null, '', '/reset-password?token=secret&invite=1');
    const first = renderHook(() => useUrlToken('t1'), { wrapper: StrictMode });
    await waitFor(() => expect(first.result.current.token).toBe('secret'));
    expect(window.location.search).toBe('?invite=1');
    first.unmount();

    const reloaded = renderHook(() => useUrlToken('t1'));
    expect(reloaded.result.current.token).toBe('secret');
    reloaded.result.current.forget();
    reloaded.unmount();
    expect(renderHook(() => useUrlToken('t1')).result.current.token).toBe('');
  });

  it('prefers the token of a newly opened link, and does not share one between pages', () => {
    sessionStorage.setItem('lms_link_token:t2', 'old');
    window.history.replaceState(null, '', '/x?token=new');
    expect(renderHook(() => useUrlToken('t2')).result.current.token).toBe('new');
    expect(renderHook(() => useUrlToken('t3')).result.current.token).toBe('');
  });
});

describe('inviting an operator', () => {
  const invite = async (answer: { invitationSent: boolean; emailConfigured: boolean }) => {
    replies = { 'POST /api/v1/users': { status: 201, body: { data: {}, ...answer } } };
    render(
      <AuthProvider>
        <OperatorsPanel />
      </AuthProvider>
    );
    fireEvent.click(screen.getByText('Invite operator'));
    fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Grace' } });
    fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Hopper' } });
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'Grace@Example.org' } });
    fireEvent.click(screen.getByText('Send invitation'));
  };

  it('uses the address the API has', async () => {
    await invite({ invitationSent: true, emailConfigured: true });
    expect(await screen.findByText('Invitation sent to grace@example.org.')).toBeTruthy();
    expect(sent('POST')).toEqual([
      {
        method: 'POST',
        url: '/api/v1/users',
        body: { email: 'grace@example.org', firstName: 'Grace', lastName: 'Hopper', role: 'SUPER_ADMIN' },
      },
    ]);
  });

  it('says so when no e-mail went out', async () => {
    await invite({ invitationSent: false, emailConfigured: false });
    expect(await screen.findByText(/this server cannot send e-mail/)).toBeTruthy();
    expect(screen.queryByText(/^Invitation sent/)).toBeNull();
  });
});

describe('an operator who has not joined yet', () => {
  it('can be sent the invitation again', async () => {
    const op = { id: 'u9', email: 'grace@example.org', firstName: 'Grace', lastName: 'Hopper', role: 'SUPER_ADMIN', status: 'INVITED' };
    replies = {
      'GET /api/v1/users': { body: { data: [op], pagination: { page: 1, limit: 100, total: 1, totalPages: 1 } } },
      'POST /api/v1/users/u9/invite': { body: { data: { id: 'u9', invitationSent: true, emailConfigured: true } } },
    };
    render(
      <AuthProvider>
        <OperatorsPanel />
      </AuthProvider>
    );
    fireEvent.click(await screen.findByLabelText('Resend invitation to Grace Hopper'));
    expect(await screen.findByText('Invitation sent to grace@example.org.')).toBeTruthy();
    expect(sent('POST').map((c) => c.url)).toEqual(['/api/v1/users/u9/invite']);
  });
});

describe('an organisation’s seats and plan', () => {
  const open = async () => {
    replies = { 'GET /api/v1/operator/tenants': { body: { data: [org] } }, 'PATCH /api/v1/operator/tenants/o1': { body: { data: org } } };
    render(<OrganisationsPanel />);
    return (await screen.findByLabelText('Seat quota for North College')) as HTMLInputElement;
  };

  it('starts from the current limit and changes nothing until it is edited', async () => {
    const box = await open();
    expect(box.value).toBe('500');
    expect((screen.getByText('Set') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(box.form!);
    expect(sent('PATCH')).toEqual([]);
  });

  it('asks before removing the limit', async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.click(screen.getByText('Set'));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(sent('PATCH')).toEqual([]);
    fireEvent.click(screen.getByText('Remove limit'));
    await waitFor(() => expect(sent('PATCH').map((c) => c.body)).toEqual([{ seatQuota: null }]));
  });

  it('asks before changing the plan', async () => {
    await open();
    const plan = screen.getByLabelText('Plan for North College');
    fireEvent.change(plan, { target: { value: 'ENTERPRISE' } });
    expect(sent('PATCH')).toEqual([]);
    fireEvent.click(screen.getByText('Change plan'));
    await waitFor(() => expect(sent('PATCH').map((c) => c.body)).toEqual([{ tier: 'ENTERPRISE' }]));
  });
});

describe('assigning a plan', () => {
  const choose = async () => {
    render(<PlansPanel />);
    await screen.findByText('North College (north)');
    fireEvent.change(screen.getByLabelText('Organisation'), { target: { value: 'o1' } });
  };

  it('does nothing until a plan is chosen, and asks before removing one', async () => {
    replies = { 'GET /api/v1/operator/tenants': { body: { data: [org] } } };
    await choose();
    expect((screen.getByText('Assign') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Plan'), { target: { value: 'none' } });
    fireEvent.click(screen.getByText('Assign'));
    expect(sent('POST')).toEqual([]);
    fireEvent.click(screen.getByText('Remove plan'));
    await waitFor(() => expect(sent('POST').map((c) => c.body)).toEqual([{ planId: null }]));
  });

  it('offers to cancel an online subscription that is in the way', async () => {
    replies = {
      'GET /api/v1/operator/tenants': { body: { data: [org] } },
      'POST /api/v1/operator/organizations/o1/plan': {
        status: 409,
        body: { error: 'This organisation pays through Razorpay: the subscription has to be cancelled first' },
      },
    };
    await choose();
    fireEvent.change(screen.getByLabelText('Plan'), { target: { value: 'none' } });
    fireEvent.click(screen.getByText('Assign'));
    fireEvent.click(screen.getByText('Remove plan'));
    fireEvent.click(await screen.findByText('Cancel subscription'));
    expect(sent('POST')).toHaveLength(1);
    fireEvent.click(screen.getByText('Cancel subscription'));
    expect(await screen.findByText(/is cancelled/)).toBeTruthy();
    expect(sent('POST')[1].url).toBe('/api/v1/operator/organizations/o1/subscription/cancel');
  });
});

describe('trial days on a new organisation', () => {
  it('leaves a blank box to the platform default', () => {
    expect(trialDaysInput(' ')).toBeUndefined();
    expect(trialDaysInput('0')).toBe(0);
    expect(trialDaysInput('14')).toBe(14);
    expect(trialDaysInput('1.5')).toBeNull();
  });
});
