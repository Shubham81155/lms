import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { brandTokens, CANVAS, shade } from '../src/lib/branding';

// WCAG 2.2 AA colour contrast of the design tokens, read from globals.css itself, so a token change that breaks
// legibility fails here instead of in a review. Text needs 4.5:1 (SC 1.4.3); borders of controls and focus rings 3:1 (SC 1.4.11).

const css = readFileSync(path.resolve(import.meta.dirname, '../src/app/globals.css'), 'utf8');

type Rgb = [number, number, number];
const tokens = (block: string): Record<string, Rgb> => {
  const out: Record<string, Rgb> = {};
  for (const m of block.matchAll(/--([a-z-]+):\s*(\d+) (\d+) (\d+);/g)) out[m[1]] = [Number(m[2]), Number(m[3]), Number(m[4])];
  return out;
};
/** The strength of each background glow at its centre. */
const alphas = (block: string): Record<string, number> =>
  Object.fromEntries([...block.matchAll(/--(glow-[a-z]+)-alpha: ([\d.]+);/g)].map((m) => [m[1], Number(m[2])]));
const mix = (over: Rgb, under: Rgb, alpha: number) => under.map((c, i) => c + (over[i] - c) * alpha) as Rgb;
/** The declarations of the first rule whose selector is exactly `selector`. */
const rule = (selector: string) => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no rule ${selector}`);
  return css.slice(start, css.indexOf('}', start));
};

const dark = tokens(rule(':root'));
const light = { ...dark, ...tokens(rule('html:not(.dark)')) };

const channel = (v: number) => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};
const luminance = ([r, g, b]: Rgb) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
export const ratio = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT = ['ink', 'ink-muted', 'ink-subtle', 'brand-fg', 'accent', 'success', 'danger', 'orchid'];
const SURFACES = ['canvas', 'surface', 'raised'];

describe.each([
  ['dark', dark, alphas(rule(':root'))],
  ['light', light, alphas(rule('html:not(.dark)'))],
] as const)('%s theme', (name, t, glow) => {
  it('the canvas in lib/branding.ts matches the token', () => {
    expect(CANVAS[name]).toEqual(t.canvas);
  });

  // The brand glow takes the organisation's colour; black is the darkest one the app can be given.
  const GLOWS: [string, Rgb, number][] = [
    ['brand', t.brand, glow['glow-brand']],
    ['black brand', [0, 0, 0], glow['glow-brand']],
    ['second', t['glow-second'], glow['glow-second']],
    ['third', t['glow-third'], glow['glow-third']],
  ];
  for (const fg of TEXT)
    for (const [label, colour, alpha] of GLOWS)
      it(`${fg} text on the ${label} glow is at least 4.5:1`, () => {
        expect(ratio(t[fg], mix(colour, t.canvas, alpha))).toBeGreaterThanOrEqual(4.5);
      });

  for (const fg of TEXT)
    for (const bg of SURFACES)
      it(`${fg} text on ${bg} is at least 4.5:1`, () => {
        expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
      });

  it('text on a filled danger button is at least 4.5:1', () => {
    expect(ratio(t['on-danger'], t['danger'])).toBeGreaterThanOrEqual(4.5);
  });

  it('marks in the brand colour (chosen answers, radio buttons) stand out at 3:1, whatever brand colour is accepted', () => {
    const lighter =
      Number(
        /--brand-mark: color-mix\(in srgb, rgb\(var\(--brand\)\), white (\d+)%\);/.exec(
          rule(name === 'dark' ? ':root' : 'html:not(.dark)')
        )?.[1]
      ) / 100;
    for (const hex of ['#4f46e5', '#a51c30', '#0f172a', '#14532d', '#1e3a8a', '#6b21a8', '#767676']) {
      const accepted = brandTokens(hex, name);
      if (!accepted) continue;
      const mark = shade(accepted.brand.split(' ').map(Number) as Rgb, lighter);
      for (const bg of SURFACES) expect(ratio(mark, t[bg]), `${hex} on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('white text on a filled brand button is at least 4.5:1', () => {
    expect(ratio(t['on-brand'], t['brand'])).toBeGreaterThanOrEqual(4.5);
    expect(ratio(t['on-brand'], t['brand-hover'])).toBeGreaterThanOrEqual(4.5);
  });

  it('the focus ring (brand-fg, see :focus-visible in globals.css) stands out from the surfaces at 3:1', () => {
    for (const bg of SURFACES) expect(ratio(t['brand-fg'], t[bg])).toBeGreaterThanOrEqual(3);
  });
});
