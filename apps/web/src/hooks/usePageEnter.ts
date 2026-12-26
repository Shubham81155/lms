'use client';

import { useEffect, type RefObject } from 'react';
import { prefersReducedMotion } from '@/lib/motion';

/**
 * Fades and lifts the page's <main> when it arrives and whenever `screen` changes. Started from script, so the page
 * is plainly visible if it never runs. Moves with `top`, not `transform`: a transformed <main> would become the
 * frame of any position:fixed pop-up inside it, and the pop-up would not fill the window.
 */
export function usePageEnter(ref: RefObject<HTMLElement | null>, screen?: string) {
  useEffect(() => {
    const main = ref.current?.querySelector('main');
    if (!main?.animate || prefersReducedMotion()) return;
    const animation = main.animate(
      [
        { opacity: 0, top: '10px' },
        { opacity: 1, top: '0px' },
      ],
      { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
    );
    return () => animation?.cancel();
  }, [ref, screen]);
}
