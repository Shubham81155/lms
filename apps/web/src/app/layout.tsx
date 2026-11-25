import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import './globals.css';
import { AuthProvider } from '@/context/AuthContext';
import { ThemeProvider } from '@/context/ThemeContext';
import { BrandingProvider } from '@/context/BrandingContext';
import { A11yEnhancements } from '@/components/A11yEnhancements';
import { LocaleProvider } from '@/lib/i18n';
import { LOCALE_COOKIE, resolveLocale } from '@/lib/i18n-core';
import { THEME_BOOT_SCRIPT } from '@/lib/theme-boot';

export const metadata: Metadata = {
  title: 'GuruGyan Learning Management System',
  description: 'GuruGyan Enterprise Multi-Tenant Learning Management System',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The person's own choice (cookie) wins, else the browser's Accept-Language, else English.
  const locale = resolveLocale({
    chosen: (await cookies()).get(LOCALE_COOKIE)?.value,
    acceptLanguage: (await headers()).get('accept-language'),
  });
  return (
    // The boot script may change the class before React hydrates, hence suppressHydrationWarning on <html>.
    <html lang={locale} className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body className="min-h-screen bg-canvas antialiased text-ink transition-colors duration-200">
        <LocaleProvider initial={locale}>
          <ThemeProvider>
            <BrandingProvider>
              <AuthProvider>
                <A11yEnhancements />
                {children}
              </AuthProvider>
            </BrandingProvider>
          </ThemeProvider>
        </LocaleProvider>
      </body>
    </html>
  );
}
