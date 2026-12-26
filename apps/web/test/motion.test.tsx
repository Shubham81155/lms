// @vitest-environment jsdom
import React, { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { crossFade, prefersReducedMotion } from '@/lib/motion';
import { usePageEnter } from '@/hooks/usePageEnter';

const setReducedMotion = (matches: boolean) =>
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches }))
  );
const doc = document as unknown as { startViewTransition?: unknown };
const proto = Element.prototype as unknown as { animate?: unknown };

beforeEach(() => setReducedMotion(false));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete doc.startViewTransition;
  delete proto.animate;
});

function Page({ screen }: { screen: string }) {
  const ref = useRef<HTMLDivElement>(null);
  usePageEnter(ref, screen);
  return (
    <div ref={ref}>
      <main>{screen}</main>
    </div>
  );
}

describe('crossFade', () => {
  it('changes the page inside a view transition where the browser has them', () => {
    const start = vi.fn((run: () => void) => run());
    doc.startViewTransition = start;
    const update = vi.fn();
    crossFade(update);
    expect(start).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it('still changes the page in a browser without them', () => {
    const update = vi.fn();
    crossFade(update);
    expect(update).toHaveBeenCalledOnce();
  });

  it('changes the page at once for people who ask for less motion', () => {
    setReducedMotion(true);
    const start = vi.fn();
    doc.startViewTransition = start;
    const update = vi.fn();
    crossFade(update);
    expect(start).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
  });
});

describe('usePageEnter', () => {
  it('animates <main> on arrival and when the screen changes, not on other renders', () => {
    const animate = vi.fn();
    proto.animate = animate;
    const { rerender } = render(<Page screen="overview" />);
    expect(animate).toHaveBeenCalledTimes(1);
    expect((animate.mock.contexts[0] as Element).tagName).toBe('MAIN');
    rerender(<Page screen="overview" />);
    expect(animate).toHaveBeenCalledTimes(1);
    rerender(<Page screen="billing" />);
    expect(animate).toHaveBeenCalledTimes(2);
  });

  it('never moves with transform, which would trap a pop-up inside the page', () => {
    const animate = vi.fn();
    proto.animate = animate;
    render(<Page screen="overview" />);
    expect(JSON.stringify(animate.mock.calls[0][0])).not.toMatch(/transform|translate|scale/);
  });

  it('does nothing for people who ask for less motion, or without browser support', () => {
    render(<Page screen="overview" />); // no Element.animate in jsdom: must not throw
    const animate = vi.fn();
    proto.animate = animate;
    setReducedMotion(true);
    render(<Page screen="billing" />);
    expect(prefersReducedMotion()).toBe(true);
    expect(animate).not.toHaveBeenCalled();
  });
});
