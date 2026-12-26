'use client';

import React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { BrandLogo } from '@/components/BrandLogo';
import { ThemeToggle } from '@/components/ThemeToggle';
import { LanguageSwitcher, useT } from '@/lib/i18n';

/** The id every public page gives its <main>, so the skip link has somewhere to go. */
export const MAIN_ID = 'main-content';

interface PublicHeaderProps {
  /** A "Back to home" link before the logo (sign-in flow pages). */
  back?: boolean;
  /** A plain "Sign in" link after the theme toggle (register, find organisation). */
  signIn?: boolean;
  /** Links shown before the language and theme controls (the landing page's section links). */
  nav?: React.ReactNode;
  /** Shown after the theme toggle (the landing page's sign-in button). */
  cta?: React.ReactNode;
  /** Stays at the top while scrolling (the long landing page). */
  sticky?: boolean;
}

// One header for every signed-out page: skip link, logo, language and theme, plus per-page extras.
export function PublicHeader({ back = false, signIn = false, nav, cta, sticky = false }: PublicHeaderProps) {
  const t = useT();
  return (
    <>
      <a
        href={`#${MAIN_ID}`}
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-xl focus:bg-brand focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-on-brand"
      >
        {t('shell.skipToContent')}
      </a>
      <header
        className={`${sticky ? 'sticky top-0 z-50' : 'relative'} border-b border-line bg-canvas/60 backdrop-blur-xl px-4 sm:px-6 py-3 sm:py-4`}
      >
        <div className="max-w-6xl mx-auto flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            {back && (
              <>
                <Link
                  href="/"
                  className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-ink-muted hover:text-brand-fg transition-colors p-2 -ml-2 rounded-lg hover:bg-raised"
                  aria-label={t('common.backToHome')}
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('common.backToHome')}</span>
                </Link>
                <span className="h-4 w-px bg-line hidden sm:block" aria-hidden="true" />
              </>
            )}
            {/* The tagline does not fit beside the controls on a phone. */}
            <span className="hidden sm:block">
              <BrandLogo />
            </span>
            <span className="sm:hidden">
              <BrandLogo showTagline={false} />
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            {nav}
            <LanguageSwitcher />
            <ThemeToggle />
            {signIn && (
              <Link
                href="/login"
                className="whitespace-nowrap px-1 py-2 text-xs font-semibold text-ink-muted hover:text-brand-fg transition-colors"
              >
                {t('common.signIn')}
              </Link>
            )}
            {cta}
          </div>
        </div>
      </header>
    </>
  );
}
