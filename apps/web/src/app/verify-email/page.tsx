'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, ApiError } from '@/lib/api';
import { AuthCard } from '@/components/AuthCard';
import { useUrlToken } from '@/hooks/useUrlToken';
import { useT } from '@/lib/i18n';

function VerifyEmail() {
  const t = useT();
  const { token, forget } = useUrlToken('verify-email');
  const [state, setState] = useState<{ status: 'working' | 'ok' | 'error'; message?: string; kind?: 'incomplete' | 'failed' }>({
    status: 'working',
  });

  useEffect(() => {
    if (token === null) return;
    if (!token) {
      setState({ status: 'error', kind: 'incomplete' });
      return;
    }
    api
      .post('/api/v1/auth/verify-email', { token })
      .then(() => {
        forget();
        setState({ status: 'ok' });
      })
      .catch((err) => setState(err instanceof ApiError ? { status: 'error', message: err.message } : { status: 'error', kind: 'failed' }));
  }, [token, forget]);

  return (
    <AuthCard title={t('flow.verify.title')}>
      <p className="text-xs text-center text-ink" role="status">
        {state.status === 'working' && t('flow.verify.working')}
        {state.status === 'ok' && t('flow.verify.ok')}
        {state.status === 'error' && (state.kind ? t(`flow.verify.${state.kind}`) : state.message)}
      </p>
      <p className="text-center text-[11px]">
        <Link href="/login" className="text-brand-fg hover:underline underline-offset-2">
          {t('flow.verify.continue')}
        </Link>
      </p>
    </AuthCard>
  );
}

export default function VerifyEmailPage() {
  return <VerifyEmail />;
}
