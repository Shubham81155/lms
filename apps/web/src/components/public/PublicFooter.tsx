'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useT } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n-core';

const LINKS = [
  { href: '/login', label: 'common.signIn' },
  { href: '/forgot-password', label: 'site.home.footer.forgot' },
  { href: '/find-organisation', label: 'find.title' },
  { href: '/register', label: 'common.registerOrganisation' },
  { href: '/privacy', label: 'privacy.page.title' },
] satisfies { href: string; label: MessageKey }[];

// One footer for every signed-out page; wraps onto several centred lines on a phone.
export function PublicFooter() {
  const t = useT();
  const pathname = usePathname();
  return (
    <footer className="relative border-t border-line bg-canvas/40">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 flex flex-col md:flex-row items-center justify-between gap-3 text-xs text-ink-subtle">
        <p className="text-center md:text-left">{t('site.home.footer.rights')}</p>
        <nav aria-label={t('site.footer.nav')}>
          <ul className="flex flex-wrap items-center justify-center gap-x-5 gap-y-1">
            {LINKS.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  aria-current={pathname === l.href ? 'page' : undefined}
                  className="inline-block py-1.5 hover:text-brand-fg transition-colors aria-[current=page]:text-ink"
                >
                  {t(l.label)}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </footer>
  );
}
