'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { startAuthentication } from '@simplewebauthn/browser';
import { api, ApiError } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { invalidateApiCache } from '@/hooks/useApiData';
import { clearDrafts } from '@/lib/quiz';
import { PUBLIC_PATHS, canView, homeFor, type Role } from '@/lib/roles';

export interface UserSession {
  id: string;
  email: string;
  name: string;
  firstName?: string;
  lastName?: string;
  avatarUrl?: string | null;
  role: Role;
  tenantId: string;
  tenantName: string;
  /** Used in public links, e.g. certificate verification. */
  tenantSlug: string;
  /** The organisation's own web address (subdomain or custom domain), when the API reports it. */
  organizationUrl: string | null;
  /** Super administrator of the platform operator organisation: may use /platform. */
  platformOperator: boolean;
  targetRoute: string;
}

interface ApiUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  avatarUrl?: string | null;
  role: Role;
  tenantId: string;
  tenant?: { name?: string; slug?: string; logoUrl?: string | null };
  platformOperator?: boolean;
  organizationUrl?: string | null;
}

interface AuthContextType {
  user: UserSession | null;
  isLoading: boolean;
  login: (
    email: string,
    password: string,
    mfaCode?: string,
    rememberMe?: boolean
  ) => Promise<{ success: boolean; targetRoute?: string; error?: string; mfaRequired?: boolean }>;
  /** Signs in with a passkey; the browser offers those it holds for this address. */
  loginWithPasskey: (rememberMe?: boolean) => Promise<{ success: boolean; targetRoute?: string; error?: string; cancelled?: boolean }>;
  /** Signs out. When the server cannot be told, the person stays signed in and sees a message. */
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  updateUserSession: (patch: Partial<UserSession>) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function toSession(u: ApiUser): UserSession {
  return {
    id: u.id,
    email: u.email,
    name: `${u.firstName} ${u.lastName}`.trim(),
    firstName: u.firstName,
    lastName: u.lastName,
    avatarUrl: u.avatarUrl ?? null,
    role: u.role,
    tenantId: u.tenantId,
    tenantName: u.tenant?.name ?? '',
    tenantSlug: u.tenant?.slug ?? '',
    organizationUrl: u.organizationUrl ?? null,
    platformOperator: u.platformOperator === true,
    // Operators land in the platform console; everyone else in their role's area.
    targetRoute: homeFor({ role: u.role, platformOperator: u.platformOperator === true }),
  };
}

// The session itself lives in an httpOnly cookie that scripts cannot read; this context only
// mirrors what the API says about the current user.
export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserSession | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();
  const pathname = usePathname();
  const t = useT();
  const [signOutFailed, setSignOutFailed] = useState(false);

  const refreshUser = useCallback(async () => {
    try {
      const data = await api.get<{ user: ApiUser }>('/api/v1/auth/me');
      setUser(toSession(data.user));
    } catch {
      // ignore if unauthenticated
    }
  }, []);

  const updateUserSession = useCallback((patch: Partial<UserSession>) => {
    setUser((prev) => (prev ? { ...prev, ...patch } : null));
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ user: ApiUser }>('/api/v1/auth/me')
      .then((data) => {
        if (!cancelled) setUser(toSession(data.user));
      })
      .catch(() => {
        if (!cancelled) setUser(null);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // UX-only guard; the real enforcement is middleware.ts and the API.
  useEffect(() => {
    if (isLoading) return;

    // Links from notifications and emails sign people in themselves (see DeepLink), keeping the destination.
    if (PUBLIC_PATHS.includes(pathname) || ['/courses/', '/quizzes/', '/assignments/'].some((p) => pathname.startsWith(p))) return;

    if (!user) {
      router.replace('/login');
      return;
    }

    if (!canView(user, pathname)) {
      router.replace(user.targetRoute || '/login');
    }
  }, [user, isLoading, pathname, router]);

  const login = useCallback(async (email: string, password: string, mfaCode?: string, rememberMe?: boolean) => {
    try {
      const data = await api.post<{ user: ApiUser }>('/api/v1/auth/login', {
        email,
        password,
        ...(mfaCode ? { mfaCode } : {}),
        ...(rememberMe === false ? { rememberMe: false } : {}),
      });
      const session = toSession(data.user);
      invalidateApiCache(); // nothing the previous person loaded may show
      setUser(session);
      return { success: true, targetRoute: session.targetRoute };
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Unable to reach the server. Please try again.';
      // The password was right but the account needs its second factor.
      const mfaRequired = err instanceof ApiError && err.status === 401 && err.details?.mfaRequired === true;
      return { success: false, error: message, mfaRequired };
    }
  }, []);

  const loginWithPasskey = useCallback(async (rememberMe?: boolean) => {
    try {
      const start = await api.post<{ data: { challengeId: string; options: Parameters<typeof startAuthentication>[0]['optionsJSON'] } }>(
        '/api/v1/auth/passkeys/login/options',
        {}
      );
      const response = await startAuthentication({ optionsJSON: start.data.options });
      const data = await api.post<{ user: ApiUser }>('/api/v1/auth/passkeys/login/verify', {
        challengeId: start.data.challengeId,
        response,
        ...(rememberMe === false ? { rememberMe: false } : {}),
      });
      const session = toSession(data.user);
      invalidateApiCache(); // nothing the previous person loaded may show
      setUser(session);
      return { success: true, targetRoute: session.targetRoute };
    } catch (err) {
      if (err instanceof ApiError) return { success: false, error: err.message };
      // The person dismissed the browser's passkey prompt, or nothing usable was found.
      return { success: false, cancelled: true };
    }
  }, []);

  const logout = useCallback(async () => {
    setSignOutFailed(false);
    try {
      await api.post('/api/v1/auth/logout');
    } catch (err) {
      // 401: the session is already over. Anything else may have left the cookie valid, and showing the sign-in
      // page then would leave the account open to the next person at this computer.
      if (!(err instanceof ApiError && err.status === 401)) {
        setSignOutFailed(true);
        return;
      }
    }
    invalidateApiCache();
    clearDrafts();
    setUser(null);
    router.push('/login');
  }, [router]);

  return (
    <AuthContext.Provider value={{ user, isLoading, login, loginWithPasskey, logout, refreshUser, updateUserSession }}>
      {children}
      {signOutFailed && (
        <div
          role="alert"
          className="fixed inset-x-4 bottom-4 z-[100] mx-auto flex max-w-md items-start justify-between gap-3 rounded-2xl border border-danger/40 bg-surface p-4 text-xs font-semibold text-danger shadow-2xl"
        >
          <span>{t('common.signOutFailed')}</span>
          <button
            type="button"
            onClick={() => setSignOutFailed(false)}
            className="shrink-0 text-ink-muted underline underline-offset-2 hover:text-ink"
          >
            {t('common.close')}
          </button>
        </div>
      )}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
