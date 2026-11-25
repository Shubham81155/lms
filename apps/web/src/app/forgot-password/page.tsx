'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';
import { AuthCard, buttonClass, errorClass, inputClass, labelClass } from '@/components/AuthCard';
import { useT } from '@/lib/i18n';

export default function ForgotPasswordPage() {
  const t = useT();
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string } | 'generic' | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ message: string }>('/api/v1/auth/forgot-password', { email });
      setMessage(res.message);
    } catch (err) {
      setError(err instanceof ApiError ? { text: err.message } : 'generic');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthCard title={t('flow.forgot.title')} subtitle={t('flow.forgot.subtitle')}>
      {message ? (
        <p role="status" className="text-xs text-success bg-success/10 border border-success/25 rounded-2xl p-3.5">
          {message}
        </p>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {error && (
            <p id="forgot-error" role="alert" className={errorClass}>
              {error === 'generic' ? t('flow.forgot.generic') : error.text}
            </p>
          )}
          <div className="space-y-1.5">
            <label htmlFor="forgot-email" className={labelClass}>
              {t('flow.forgot.email')}
            </label>
            <input
              id="forgot-email"
              type="email"
              inputMode="email"
              required
              maxLength={254}
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t('common.emailPlaceholder')}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'forgot-error' : undefined}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className={inputClass}
            />
          </div>
          <button type="submit" disabled={busy} aria-busy={busy} className={buttonClass}>
            {busy ? t('flow.forgot.sending') : t('flow.forgot.send')}
          </button>
        </form>
      )}
      <p className="text-center text-[11px]">
        <Link href="/login" className="text-brand-fg hover:underline underline-offset-2">
          {t('flow.forgot.back')}
        </Link>
      </p>
    </AuthCard>
  );
}
