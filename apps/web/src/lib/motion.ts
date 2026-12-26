import { flushSync } from 'react-dom';

/** globals.css already stops CSS motion for people who ask for less of it; motion started from script must check itself. */
export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Makes a change to the whole page (light to dark, say) as a cross-fade where the browser can, else at once. */
export function crossFade(update: () => void) {
  const doc = document as Document & { startViewTransition?: (run: () => void) => unknown };
  if (!doc.startViewTransition || prefersReducedMotion()) {
    update();
    return;
  }
  // The browser takes its "after" picture when the callback returns, so React has to have rendered by then.
  doc.startViewTransition(() => flushSync(update));
}
