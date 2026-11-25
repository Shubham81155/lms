import React from 'react';
import { MAIN_ID, PublicHeader } from '@/components/public/PublicHeader';
import { PublicFooter } from '@/components/public/PublicFooter';

export function AuthCard({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col relative overflow-hidden">
      <div
        aria-hidden="true"
        className="absolute top-24 left-1/2 -translate-x-1/2 h-[420px] w-[720px] max-w-full rounded-full bg-brand/15 blur-3xl"
      />
      <PublicHeader />
      <main id={MAIN_ID} className="relative flex-1 flex items-center justify-center px-4 py-8 sm:p-6">
        <div className="w-full max-w-md bg-surface border border-line rounded-3xl p-6 sm:p-8 space-y-6 shadow-2xl shadow-black/20">
          <div className="text-center space-y-1.5">
            <h1 className="text-2xl font-extrabold text-ink">{title}</h1>
            {subtitle && <p className="text-xs text-ink-muted">{subtitle}</p>}
          </div>
          {children}
        </div>
      </main>
      <PublicFooter />
    </div>
  );
}

// 16px text on phones so iOS does not zoom the page when a field gets focus; the usual 12px from `sm` up.
export const inputClass =
  'w-full bg-canvas border border-line rounded-xl px-4 py-2.5 text-base sm:text-xs text-ink placeholder:text-ink-subtle focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 aria-[invalid=true]:border-danger transition-colors';
export const buttonClass =
  'w-full py-3 bg-brand hover:bg-brand-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-brand rounded-xl text-xs font-bold shadow-lg shadow-brand/25 transition-all';
export const labelClass = 'block text-xs font-semibold text-ink';
export const hintClass = 'text-[11px] text-ink-subtle';
export const errorClass = 'p-3.5 bg-danger/10 border border-danger/30 rounded-2xl text-xs text-danger';
