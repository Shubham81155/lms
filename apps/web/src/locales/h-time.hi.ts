import type { timeEn } from './h-time.en';

// हिन्दी संदेश for shared helpers (time), spread into hi.ts.
export const timeHi: Record<keyof typeof timeEn, string> = {
  'time.ago.now': 'अभी-अभी',
  'time.ago.min': '{count} मिनट पहले',
  'time.ago.hour': '{count} घंटे पहले',
  'time.ago.day': '{count} दिन पहले',
  'time.until.past': 'जारी है या बीत चुका',
  'time.until.min': '{count} मिनट में',
  'time.until.hour': '{count} घंटे में',
  'time.until.day': '{count} दिन में',
};
