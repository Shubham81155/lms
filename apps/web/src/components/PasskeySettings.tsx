'use client';

import React, { useState } from 'react';
import { Fingerprint } from 'lucide-react';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { api, ApiError } from '@/lib/api';
import { useAction, useApiData } from '@/hooks/useApiData';
import { Banner } from '@/components/admin/IdentityPanels';
import { useT } from '@/lib/i18n';

const card = 'bg-canvas border border-line rounded-2xl p-5 space-y-3';
const input =
  'w-full bg-surface border border-line rounded-xl px-3 py-2 text-xs text-ink placeholder:text-ink-subtle focus:outline-none focus:border-brand';
const primaryBtn = 'px-4 py-2 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-xl text-xs font-bold';
const ghostBtn =
  'px-3 py-1.5 bg-surface hover:bg-raised border border-line text-ink rounded-lg text-[11px] font-semibold disabled:opacity-50';

interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  backedUp: boolean;
}

/** Passkeys (WebAuthn) on /api/v1/auth/passkeys: add, rename and remove. */
export const PasskeySettings: React.FC = () => {
  const t = useT();
  // Accounts with a password confirm it before adding a passkey (accounts that only use single sign-on have none).
  const { data: mfa } = useApiData<{ data: { hasPassword: boolean } }>('/api/v1/auth/mfa/status');
  const hasPassword = mfa?.data.hasPassword ?? true;
  const { data, reload } = useApiData<{ data: Passkey[] }>('/api/v1/auth/passkeys');
  const { busy, error, run, clearError } = useAction();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const list = data?.data;

  if (!list) return null;
  const supported = browserSupportsWebAuthn();

  const create = (e: React.FormEvent) => {
    e.preventDefault();
    setNote(null);
    run(async () => {
      const start = await api
        .post<{ data: { challengeId: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] } }>(
          '/api/v1/auth/passkeys/register/options',
          hasPassword ? { password } : {}
        )
        .catch((err) => {
          if (err instanceof ApiError && err.code === 'PASSWORD_INVALID') throw new Error(t('privacy.passkeys.passwordWrong'));
          throw err;
        });
      let response;
      try {
        response = await startRegistration({ optionsJSON: start.data.options });
      } catch {
        // The browser prompt was dismissed or the authenticator refused.
        setNote(t('privacy.passkeys.cancelled'));
        return;
      }
      await api.post('/api/v1/auth/passkeys/register/verify', {
        challengeId: start.data.challengeId,
        response,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      setAdding(false);
      setName('');
      setPassword('');
      await reload();
    });
  };

  const rename = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renaming) return;
    run(async () => {
      await api.patch(`/api/v1/auth/passkeys/${renaming.id}`, { name: renaming.name.trim() });
      setRenaming(null);
      await reload();
    });
  };

  const remove = (p: Passkey) => {
    if (!window.confirm(t('privacy.passkeys.removeConfirm'))) return;
    run(async () => {
      await api.delete(`/api/v1/auth/passkeys/${p.id}`);
      await reload();
    });
  };

  return (
    <div className={card}>
      <div className="flex items-center gap-2 text-sm font-bold text-ink">
        <Fingerprint className="h-4 w-4 text-brand-fg" />
        {t('privacy.passkeys.title')}
      </div>
      <p className="text-xs text-ink-muted">{t('privacy.passkeys.help')}</p>
      {error && <Banner kind="error">{error}</Banner>}
      {note && <Banner kind="error">{note}</Banner>}
      {!supported && <p className="text-xs text-ink-muted">{t('privacy.passkeys.unsupported')}</p>}

      {list.length === 0 ? (
        <p className="text-xs text-ink-subtle">{t('privacy.passkeys.none')}</p>
      ) : (
        <ul className="divide-y divide-line">
          {list.map((p) => (
            <li key={p.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
              {renaming?.id === p.id ? (
                <form onSubmit={rename} className="flex items-center gap-2">
                  <input
                    className={input}
                    value={renaming.name}
                    maxLength={60}
                    onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
                    aria-label={t('privacy.passkeys.name')}
                  />
                  <button className={primaryBtn} disabled={busy || !renaming.name.trim()}>
                    {t('privacy.passkeys.save')}
                  </button>
                  <button type="button" className={ghostBtn} onClick={() => setRenaming(null)}>
                    {t('privacy.mfa.cancel')}
                  </button>
                </form>
              ) : (
                <>
                  <div className="text-xs">
                    <div className="font-semibold text-ink">
                      {p.name}
                      {p.backedUp && <span className="ml-2 text-[10px] text-ink-subtle">{t('privacy.passkeys.synced')}</span>}
                    </div>
                    <div className="text-[11px] text-ink-subtle">
                      {t('privacy.passkeys.added', { date: t.date(p.createdAt) })},{' '}
                      {p.lastUsedAt ? t('privacy.passkeys.lastUsed', { date: t.date(p.lastUsedAt) }) : t('privacy.passkeys.never')}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button className={ghostBtn} onClick={() => setRenaming({ id: p.id, name: p.name })} disabled={busy}>
                      {t('privacy.passkeys.rename')}
                    </button>
                    <button className={ghostBtn} onClick={() => remove(p)} disabled={busy}>
                      {t('privacy.passkeys.remove')}
                    </button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {supported && !adding && (
        <button className={primaryBtn} onClick={() => setAdding(true)}>
          {t('privacy.passkeys.add')}
        </button>
      )}
      {supported && adding && (
        <form onSubmit={create} className="space-y-2 max-w-sm">
          <input
            className={input}
            value={name}
            maxLength={60}
            onChange={(e) => {
              clearError();
              setName(e.target.value);
            }}
            placeholder={t('privacy.passkeys.name')}
            aria-label={t('privacy.passkeys.name')}
          />
          {hasPassword && (
            <input
              className={input}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={t('privacy.passkeys.password')}
              aria-label={t('privacy.passkeys.password')}
            />
          )}
          <div className="flex gap-2">
            <button className={primaryBtn} disabled={busy || (hasPassword && !password)}>
              {t('privacy.passkeys.create')}
            </button>
            <button type="button" className={ghostBtn} onClick={() => setAdding(false)}>
              {t('privacy.mfa.cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
