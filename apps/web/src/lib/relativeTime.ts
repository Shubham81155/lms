// The one place that turns a timestamp into "5 min ago" / "In 3 h" / "in 10 min" in the viewer's language.
// (English-only twins for non-React code: timeAgo in hooks/useNotifications, countdown in hooks/useEngagement.)

import type { Translator } from '@/lib/i18n';
import { startsIn, startsInParts } from '@/lib/live';

/** "just now", "5 min ago", "3 h ago", "2 d ago". Never negative: a clock-skewed future time reads "just now". */
export function timeAgoText(t: Translator, iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return t('time.ago.now');
  if (s < 3600) return t('time.ago.min', { count: t.number(Math.floor(s / 60)) });
  if (s < 86_400) return t('time.ago.hour', { count: t.number(Math.floor(s / 3600)) });
  return t('time.ago.day', { count: t.number(Math.floor(s / 86_400)) });
}

/** "In 30 min", "In 8 h", "In 5 days", or "In progress or past" once the start has come. */
export function countdownText(t: Translator, startsAt: string, now: number = Date.now()): string {
  const ms = new Date(startsAt).getTime() - now;
  if (ms <= 0) return t('time.until.past');
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return t('time.until.min', { count: t.number(Math.max(1, Math.floor(ms / 60_000))) });
  if (h < 48) return t('time.until.hour', { count: t.number(h) });
  return t('time.until.day', { count: t.number(Math.floor(h / 24)) });
}

/** Either side of now: "now", "in 5 min", "3 h ago"... Rounding is lib/live's startsIn, in the viewer's language. */
export function aroundNowText(t: Translator, scheduledAt: string, now: number = Date.now()): string {
  const p = startsInParts(scheduledAt, now);
  return t.dyn(p.key, startsIn(scheduledAt, now), p.count === undefined ? undefined : { count: t.number(p.count) });
}
