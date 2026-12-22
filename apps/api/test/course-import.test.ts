import { describe, it, expect } from 'vitest';
import { htmlToText, parseCartridge, parseOutlineCsv } from '../src/lib/course-import';

const text = (html: string) => htmlToText(html).text;

describe('htmlToText', () => {
  it('keeps the readable text, links and line breaks, and drops everything that could run', () => {
    const page = htmlToText(
      '<html><head><title>A &amp; B</title><style>x{}</style></head><body><h1>Hi</h1><p>One<br>two</p><ul><li>a</li></ul>' +
        '<a href="https://x.org/?a=1&amp;b=2">the <b>site</b></a> <a href="javascript:alert(1)">bad</a><img src=x><script>evil()</script></body></html>'
    );
    expect(page).toEqual({ title: 'A & B', skipped: 1, text: 'Hi\n\nOne\ntwo\n\n- a\n\nthe site (https://x.org/?a=1&b=2) bad' });
  });

  it('does not mistake a less-than sign for a tag', () => {
    expect(text('2 < 3 and <b>4</b>')).toBe('2 < 3 and 4');
  });

  it('stays fast on 2 MB of broken markup', () => {
    // Quadratic patterns took 16 seconds for 80 KB of "<" and would have blocked the server for hours here.
    for (const piece of ['<', '<!--', '<a href="">', '<script>', '<title', ' ']) {
      const started = performance.now();
      htmlToText(piece.repeat(Math.floor(2_000_000 / piece.length)));
      expect(performance.now() - started, piece).toBeLessThan(10_000);
    }
  });
});

describe('imports', () => {
  it('reads a page once however often the outline lists it', () => {
    const items = Array.from({ length: 50 }, (_, i) => `<item identifier="i${i}" identifierref="r"><title>L${i}</title></item>`).join('');
    const manifest = `<manifest><organizations><organization><item identifier="m"><title>M</title>${items}</item><item identifier="n"><title>N</title><item identifier="z"/></item></organization></organizations>
      <resources><resource identifier="r" type="webcontent" href="p.html"/></resources></manifest>`;
    const { plan, report } = parseCartridge({
      texts: new Map([
        ['imsmanifest.xml', manifest],
        ['p.html', '<p>Text</p>'],
      ]),
      paths: new Set(['imsmanifest.xml', 'p.html']),
      tooLarge: new Set(),
    });
    expect(plan.modules[0].lessons).toHaveLength(1);
    expect(report.counts.rejected).toBe(49);
    expect(report.rejected[0].reason).toMatch(/more than once/);
  });

  it('never leaves half a character, which PostgreSQL refuses to store', () => {
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
    // The report cuts items to 200 characters, here in the middle of the emoji.
    const { report } = parseOutlineCsv(`module\n${'x'.repeat(199)}😀 end`);
    expect(lone.test(report.accepted[0].item)).toBe(false);
  });
});
