import path from 'path';
import yauzl from 'yauzl';
import { DOMParser } from '@xmldom/xmldom';
import { ContentType, Prisma } from '@enterprise-lms/database';
import { HttpError } from './http';
import { parseCsv } from './csv';
import { SCORM_LIMITS, safeEntryPath } from './scorm';
import { runInTenantTransaction } from './prisma';
import { writeVersion } from './course-versions';

// Importing a course outline from CSV or an IMS Common Cartridge. Both produce a plan (what would be added)
// and a per-item report (what was taken and what was refused, with the reason); the plan is kept by the
// route until a teacher confirms it. Importing only ever adds modules, lessons and quizzes.

export const IMPORT_LIMITS = { csvBytes: 1024 * 1024, modules: 200, lessons: 1000, quizzes: 50, questions: 500, textBytes: 200_000 };
/** Most bytes of readable text (manifest, pages, quiz files) taken from one cartridge. */
const MAX_CAPTURE_BYTES = 40 * 1024 * 1024;
const MAX_CAPTURE_FILE = 2 * 1024 * 1024;
const MAX_REPORT_ROWS = 500;

export interface PlanLesson {
  title: string;
  contentType: 'RICHTEXT' | 'VIDEO';
  bodyContent: string | null;
  mediaUrl: string | null;
  estimatedMinutes: number;
}
export interface PlanModule {
  title: string;
  lessons: PlanLesson[];
}
export interface PlanQuestion {
  text: string;
  points: number;
  options: { id: string; text: string; isCorrect: boolean }[];
}
export interface PlanQuiz {
  title: string;
  questions: PlanQuestion[];
}
export interface ImportPlan {
  modules: PlanModule[];
  quizzes: PlanQuiz[];
}
export interface ReportItem {
  kind: 'module' | 'lesson' | 'quiz' | 'question' | 'file' | 'row';
  item: string;
  /** Why it was refused, or a caveat about something that was taken. */
  reason?: string;
}
export interface ImportReport {
  accepted: ReportItem[];
  rejected: ReportItem[];
  warnings: ReportItem[];
  counts: { modules: number; lessons: number; quizzes: number; questions: number; rejected: number };
  /** True when the lists above were cut (counts are exact). */
  truncated: boolean;
}
export interface ImportResult {
  plan: ImportPlan;
  report: ImportReport;
}

const clean = (s: string) => [...s].filter((c) => c === '\n' || c === '\t' || c.charCodeAt(0) >= 0x20).join('');
const oneLine = (s: string) => clean(s).replace(/\s+/g, ' ').trim();

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Drops half characters (left by cutting text to length, or written as &#xD800;): PostgreSQL refuses to store them. */
const storable = (r: ImportResult): ImportResult =>
  JSON.parse(JSON.stringify(r, (_key, v: unknown) => (typeof v === 'string' ? v.replace(LONE_SURROGATE, '') : v)));

class Collector {
  accepted: ReportItem[] = [];
  rejected: ReportItem[] = [];
  warnings: ReportItem[] = [];
  private cut = false;
  private push(list: ReportItem[], item: ReportItem) {
    if (list.length >= MAX_REPORT_ROWS) this.cut = true;
    else list.push({ ...item, item: item.item.slice(0, 200) });
  }
  accept = (item: ReportItem) => this.push(this.accepted, item);
  reject = (item: ReportItem) => {
    this.rejectedCount++;
    this.push(this.rejected, item);
  };
  warn = (item: ReportItem) => this.push(this.warnings, item);
  rejectedCount = 0;
  finish(plan: ImportPlan): ImportReport {
    return {
      accepted: this.accepted,
      rejected: this.rejected,
      warnings: this.warnings,
      counts: {
        modules: plan.modules.length,
        lessons: plan.modules.reduce((n, m) => n + m.lessons.length, 0),
        quizzes: plan.quizzes.length,
        questions: plan.quizzes.reduce((n, q) => n + q.questions.length, 0),
        rejected: this.rejectedCount,
      },
      truncated: this.cut,
    };
  }
}

const isHttp = (u: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(u).protocol) && u.length <= 2048;
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * Reads an outline CSV. Columns (header row required, any order, case-insensitive): module (required),
 * lesson, type (RICHTEXT or VIDEO, default RICHTEXT), minutes, content, url. A row with a module and no lesson
 * only declares the module. Rows that cannot be used are refused one by one with the reason.
 */
export function parseOutlineCsv(text: string): ImportResult {
  if (Buffer.byteLength(text) > IMPORT_LIMITS.csvBytes) throw new HttpError(400, 'The CSV is larger than 1 MB');
  let rows: string[][];
  try {
    rows = parseCsv(text);
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : 'The CSV could not be read');
  }
  if (rows.length < 2) throw new HttpError(400, 'The CSV needs a header row and at least one row');
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const known = ['module', 'lesson', 'type', 'minutes', 'content', 'url'];
  if (col('module') < 0) throw new HttpError(400, 'The CSV needs a "module" column');
  const unknownCols = header.filter((h) => h && !known.includes(h));

  const c = new Collector();
  const modules = new Map<string, PlanModule>();
  let lessonCount = 0;
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const cell = (name: string) => (col(name) >= 0 ? (r[col(name)] ?? '') : '');
    const rowLabel = `Row ${line}`;
    const moduleTitle = oneLine(cell('module'));
    const lessonTitle = oneLine(cell('lesson'));
    if (!moduleTitle) return c.reject({ kind: 'row', item: rowLabel, reason: 'The module is empty' });
    if (moduleTitle.length > 255)
      return c.reject({ kind: 'row', item: rowLabel, reason: 'The module title is longer than 255 characters' });
    if (lessonTitle.length > 255)
      return c.reject({ kind: 'row', item: rowLabel, reason: 'The lesson title is longer than 255 characters' });

    let lesson: PlanLesson | null = null;
    if (lessonTitle) {
      const type = (cell('type').trim().toUpperCase() || 'RICHTEXT') as string;
      if (type !== 'RICHTEXT' && type !== 'VIDEO')
        return c.reject({
          kind: 'row',
          item: `${rowLabel}: ${lessonTitle}`,
          reason: `Lesson type "${type.slice(0, 40)}" is not supported (use RICHTEXT or VIDEO)`,
        });
      const url = cell('url').trim();
      if (url && !isHttp(url))
        return c.reject({ kind: 'row', item: `${rowLabel}: ${lessonTitle}`, reason: 'The url must be an http(s) address' });
      if (type === 'VIDEO' && !url)
        return c.reject({ kind: 'row', item: `${rowLabel}: ${lessonTitle}`, reason: 'A VIDEO lesson needs a url' });
      const minutesText = cell('minutes').trim();
      const minutes = minutesText === '' ? 15 : Number(minutesText);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
        return c.reject({ kind: 'row', item: `${rowLabel}: ${lessonTitle}`, reason: 'minutes must be a whole number from 1 to 1440' });
      const body = clean(cell('content')).trim();
      if (Buffer.byteLength(body) > IMPORT_LIMITS.textBytes)
        return c.reject({ kind: 'row', item: `${rowLabel}: ${lessonTitle}`, reason: 'The content is longer than 200,000 characters' });
      if (lessonCount >= IMPORT_LIMITS.lessons)
        return c.reject({
          kind: 'row',
          item: `${rowLabel}: ${lessonTitle}`,
          reason: `An import can add at most ${IMPORT_LIMITS.lessons} lessons`,
        });
      lesson = { title: lessonTitle, contentType: type, bodyContent: body || null, mediaUrl: url || null, estimatedMinutes: minutes };
    }

    let mod = modules.get(moduleTitle);
    if (!mod) {
      if (modules.size >= IMPORT_LIMITS.modules)
        return c.reject({ kind: 'row', item: rowLabel, reason: `An import can add at most ${IMPORT_LIMITS.modules} modules` });
      mod = { title: moduleTitle, lessons: [] };
      modules.set(moduleTitle, mod);
      c.accept({ kind: 'module', item: moduleTitle });
    }
    if (lesson) {
      mod.lessons.push(lesson);
      lessonCount++;
      c.accept({ kind: 'lesson', item: `${moduleTitle} / ${lesson.title}` });
    }
  });
  if (unknownCols.length) c.warn({ kind: 'file', item: 'Columns', reason: `Ignored: ${unknownCols.join(', ').slice(0, 150)}` });
  const plan: ImportPlan = { modules: [...modules.values()], quizzes: [] };
  if (plan.modules.length === 0) throw new HttpError(400, 'Nothing in the CSV could be imported: ' + (c.rejected[0]?.reason ?? 'no rows'));
  return storable({ plan, report: c.finish(plan) });
}

// ---------------------------------------------------------------------------
// Common Cartridge
// ---------------------------------------------------------------------------

/** Text files read from a cartridge, keyed by their safe path. Other entries are counted but never read. */
export interface CartridgeFiles {
  texts: Map<string, string>;
  /** Every path in the archive. */
  paths: Set<string>;
  /** Readable files that were skipped because they are too large. */
  tooLarge: Set<string>;
}

const READABLE = /\.(xml|html?|xhtml|txt)$/i;

const openZip = (file: string) =>
  new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, autoClose: true, validateEntrySizes: true, decodeStrings: true }, (err, zip) =>
      err || !zip ? reject(err) : resolve(zip)
    )
  );

/**
 * Reads the text files of a cartridge zip (a file on disk) into memory. Nothing is extracted to disk or
 * storage, so a path like "../x" can never be written anywhere, but such names are still refused outright,
 * as for SCORM packages: absolute paths, "..", backslashes, drive letters and control characters, plus the
 * SCORM limits on file count and declared size. Entries are decompressed only for the files read (each at
 * most 2 MB, 40 MB together); yauzl checks the real size against the declared one.
 */
export async function readCartridge(zipPath: string): Promise<CartridgeFiles> {
  let zip: yauzl.ZipFile;
  try {
    zip = await openZip(zipPath);
  } catch {
    throw new HttpError(400, 'That file is not a zip archive');
  }
  const out: CartridgeFiles = { texts: new Map(), paths: new Set(), tooLarge: new Set() };
  let declared = 0;
  let captured = 0;
  await new Promise<void>((resolve, reject) => {
    const fail = (e: unknown) => {
      zip.close();
      reject(e);
    };
    zip.on('error', (e: Error) =>
      fail(
        e instanceof HttpError
          ? e
          : /invalid (relative path|characters in fileName)|absolute path/i.test(e.message)
            ? new HttpError(400, `The package contains an unsafe path (${e.message.slice(0, 120)})`)
            : new HttpError(400, 'The zip archive is damaged')
      )
    );
    zip.on('end', () => resolve());
    zip.on('entry', (entry: yauzl.Entry) => {
      (async () => {
        if (entry.fileName.endsWith('/')) return;
        const p = safeEntryPath(entry.fileName);
        if (!p) throw new HttpError(400, `The package contains an unsafe path: ${entry.fileName.slice(0, 120)}`);
        if (p.startsWith('__MACOSX/') || p.split('/').pop() === '.DS_Store') return;
        if (out.paths.size >= SCORM_LIMITS.maxFiles)
          throw new HttpError(400, `Packages can contain at most ${SCORM_LIMITS.maxFiles} files`);
        if (entry.uncompressedSize > SCORM_LIMITS.maxFileBytes) throw new HttpError(400, `${p} is too large`);
        declared += entry.uncompressedSize;
        if (declared > SCORM_LIMITS.maxTotalBytes) throw new HttpError(400, 'The package unpacks to more than 1 GB');
        out.paths.add(p);
        if (!READABLE.test(p)) return;
        if (entry.uncompressedSize > MAX_CAPTURE_FILE) {
          out.tooLarge.add(p);
          return;
        }
        captured += entry.uncompressedSize;
        if (captured > MAX_CAPTURE_BYTES) throw new HttpError(400, 'The readable files in the package add up to more than 40 MB');
        const stream = await new Promise<NodeJS.ReadableStream>((res, rej) =>
          zip.openReadStream(entry, (e, s) => (e || !s ? rej(e) : res(s)))
        );
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += (chunk as Buffer).length;
          if (size > MAX_CAPTURE_FILE) throw new HttpError(400, `${p} is larger than it says it is`);
          chunks.push(chunk as Buffer);
        }
        out.texts.set(p, Buffer.concat(chunks).toString('utf8'));
      })().then(() => zip.readEntry(), fail);
    });
    zip.readEntry();
  });
  return out;
}

const localName = (el: Element) => el.localName || el.nodeName.replace(/^.*:/, '');
const kids = (el: Element, name?: string) =>
  Array.from(el.childNodes).filter((n): n is Element => n.nodeType === 1 && (!name || localName(n as Element) === name));
const kid = (el: Element, name: string) => kids(el, name)[0] ?? null;
const txt = (el: Element | null | undefined) => el?.textContent?.trim() || null;
const descendants = (el: Element, name: string): Element[] => Array.from(el.getElementsByTagName('*')).filter((e) => localName(e) === name);

function parseXml(xml: string): Element {
  // Entity declarations are how "billion laughs" files are built; no cartridge needs them.
  if (/<!ENTITY/i.test(xml)) throw new Error('XML entity declarations are not allowed');
  const doc = new DOMParser({ errorHandler: { warning: () => undefined, error: () => undefined } }).parseFromString(xml, 'text/xml');
  const root = doc?.documentElement;
  if (!root) throw new Error('The XML could not be read');
  return root as unknown as Element;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '-',
  hellip: '...',
  rsquo: "'",
  lsquo: "'",
  ldquo: '"',
  rdquo: '"',
};
const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

const HIDDEN_TAGS = new Set(['script', 'style', 'head', 'noscript']);
const EMBED_TAGS = new Set(['img', 'iframe', 'video', 'audio', 'object', 'embed', 'svg', 'canvas']);
const BLOCK_TAGS = new Set('p div h1 h2 h3 h4 h5 h6 li ul ol tr table section article blockquote pre'.split(' '));

/**
 * A page's readable text. Tags are dropped (the lesson viewer shows plain text, so nothing in a page can run),
 * links keep their address in brackets, block elements become line breaks. Returns what was left out.
 */
export function htmlToText(html: string): { title: string | null; text: string; skipped: number } {
  const title = elementContent(html, 'title');
  const { text, skipped } = scanHtml(elementContent(html, 'body') ?? html);
  return { title: title === null ? null : oneLine(scanHtml(title).text) || null, text, skipped };
}

/** What is between the first <name ...> and its closing tag (or the end); null when there is no such element. */
function elementContent(html: string, name: 'title' | 'body'): string | null {
  const open = new RegExp(`<${name}\\b`, 'i').exec(html);
  const start = open ? html.indexOf('>', open.index) + 1 : 0;
  if (start === 0) return null;
  const close = new RegExp(`</${name}\\s*>`, 'gi');
  close.lastIndex = start;
  const end = close.exec(html)?.index;
  // An unclosed <title> would swallow the page.
  if (end === undefined && name === 'title') return null;
  return html.slice(start, end);
}

/**
 * One pass over the markup. Uploaded pages can be 2 MB of anything, so this must stay linear: patterns such as
 * /<[^>]*>/g rescan to the end for every unclosed "<" and would block the server for hours.
 */
function scanHtml(s: string): { text: string; skipped: number } {
  const out: string[] = [];
  const unclosed = new Set<string>();
  let skipped = 0;
  let link: { href: string; from: number } | null = null;
  const endLink = () => {
    if (!link) return;
    const label = out.splice(link.from).join('').trim();
    out.push(
      /^https?:/i.test(link.href) && isHttp(link.href) ? (label && label !== link.href ? `${label} (${link.href})` : link.href) : label
    );
    link = null;
  };
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) {
      out.push(decodeEntities(s.slice(i)));
      break;
    }
    if (lt > i) out.push(decodeEntities(s.slice(i, lt)));
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    // "a < b" is text, not a tag.
    if (!/[a-z/!?]/i.test(s[lt + 1] ?? '')) {
      out.push('<');
      i = lt + 1;
      continue;
    }
    const gt = s.indexOf('>', lt);
    if (gt < 0) {
      out.push(decodeEntities(s.slice(lt)));
      break;
    }
    i = gt + 1;
    const [, slash, rawName] = /^<(\/?)([a-z][a-z0-9]*)?/i.exec(s.slice(lt, Math.min(gt, lt + 40)))!;
    const name = (rawName ?? '').toLowerCase();
    if (slash) {
      if (name === 'a') endLink();
      else if (BLOCK_TAGS.has(name)) out.push('\n\n');
    } else if (HIDDEN_TAGS.has(name) && !unclosed.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, 'gi');
      close.lastIndex = i;
      if (close.exec(s)) i = close.lastIndex;
      else unclosed.add(name);
    } else if (name === 'br') out.push('\n');
    else if (name === 'li') out.push('\n- ');
    else if (EMBED_TAGS.has(name)) skipped++;
    else if (name === 'a') {
      endLink();
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(s.slice(lt, gt));
      if (href) link = { href: decodeEntities((href[1] ?? href[2]).trim()), from: out.length };
    }
  }
  endLink();
  const text = clean(out.join(''))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, skipped };
}

interface Resource {
  id: string;
  type: string;
  href: string | null;
  base: string;
}

const QTI_ASSESSMENT = /^imsqti_xmlv1p[12]\/imscc_xmlv1p[0-9]+\/assessment$/;
const lastSegment = (s: string) => s.split('/').pop() ?? s;

/** Reads a QTI 1.2 assessment; items that are not plain single-answer choice questions are refused one by one. */
function parseQti(xml: string, c: Collector, label: string): PlanQuiz | null {
  let root: Element;
  try {
    root = parseXml(xml);
  } catch (e) {
    c.reject({ kind: 'quiz', item: label, reason: e instanceof Error ? e.message : 'The quiz file could not be read' });
    return null;
  }
  const assessment = descendants(root, 'assessment')[0];
  const items = descendants(root, 'item');
  if (!assessment || items.length === 0) {
    c.reject({ kind: 'quiz', item: label, reason: 'No questions found (only QTI 1.2 assessments are read)' });
    return null;
  }
  const quiz: PlanQuiz = { title: oneLine(assessment.getAttribute('title') ?? '') || label, questions: [] };
  items.forEach((item, i) => {
    const qLabel = `${label} / question ${i + 1}`;
    const refuse = (reason: string) => c.reject({ kind: 'question', item: qLabel, reason });
    if (quiz.questions.length >= IMPORT_LIMITS.questions) return refuse(`A quiz can have at most ${IMPORT_LIMITS.questions} questions`);
    const presentation = kid(item, 'presentation');
    if (!presentation) return refuse('No question text');
    const choices = descendants(presentation, 'response_lid');
    if (choices.length !== 1 || descendants(presentation, 'response_str').length || descendants(presentation, 'response_grp').length)
      return refuse('Only single-answer multiple-choice and true/false questions can be imported');
    const lid = choices[0];
    if ((lid.getAttribute('rcardinality') ?? 'Single').toLowerCase() !== 'single')
      return refuse('Multiple-answer questions are not supported');
    // Question text: the first material before the choices.
    const stem = kids(presentation, 'material')[0] ?? null;
    const text = stem
      ? htmlToText(
          descendants(stem, 'mattext')
            .map((m) => m.textContent ?? '')
            .join('\n')
        ).text
      : '';
    if (!text) return refuse('No question text');
    const labels = descendants(lid, 'response_label');
    const options = labels.map((l) => ({
      ident: l.getAttribute('ident') ?? '',
      text: htmlToText(
        descendants(l, 'mattext')
          .map((m) => m.textContent ?? '')
          .join('\n')
      ).text,
    }));
    if (options.length < 2 || options.some((o) => !o.ident || !o.text)) return refuse('A choice is missing its text');
    const respId = lid.getAttribute('ident') ?? '';
    // Correct answer: a condition that is just "this choice was picked" and gives points.
    const correct = new Set<string>();
    const points = 1;
    for (const rc of descendants(item, 'respcondition')) {
      const cond = kid(rc, 'conditionvar');
      const set = descendants(rc, 'setvar')[0];
      const score = set ? Number(set.textContent) : NaN;
      if (!cond || !(score > 0)) continue;
      const eq = kids(cond, 'varequal');
      if (eq.length === 1 && kids(cond).length === 1 && (!eq[0].getAttribute('respident') || eq[0].getAttribute('respident') === respId)) {
        correct.add(eq[0].textContent?.trim() ?? '');
      }
    }
    const rightOnes = options.filter((o) => correct.has(o.ident));
    if (rightOnes.length !== 1) return refuse('Could not find exactly one correct choice');
    quiz.questions.push({
      text: text.slice(0, 10_000),
      points,
      options: options.map((o, k) => ({ id: `o${k + 1}`, text: o.text.slice(0, 2000), isCorrect: o === rightOnes[0] })),
    });
    c.accept({ kind: 'question', item: qLabel });
  });
  if (quiz.questions.length === 0) {
    c.reject({ kind: 'quiz', item: label, reason: 'None of its questions could be imported' });
    return null;
  }
  c.accept({ kind: 'quiz', item: quiz.title, reason: `${quiz.questions.length} of ${items.length} question(s)` });
  return quiz;
}

/**
 * Reads a Common Cartridge (files from readCartridge): the outline in imsmanifest.xml becomes modules and
 * lessons; web pages become reading lessons (plain text), web links become lessons holding the link, QTI 1.2
 * single-answer assessments become quizzes. Everything else (discussions, LTI tools, assignments, media and
 * documents, multi-answer or text-answer questions) is refused with its name and reason.
 */
export function parseCartridge(files: CartridgeFiles): ImportResult {
  // The shallowest manifest wins, as for SCORM packages.
  const manifests = [...files.texts.keys()]
    .filter((p) => lastSegment(p).toLowerCase() === 'imsmanifest.xml')
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (manifests.length === 0) throw new HttpError(400, 'This is not a Common Cartridge: it has no imsmanifest.xml');
  const manifestPath = manifests[0];
  const dir = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) : '';
  let root: Element;
  try {
    root = parseXml(files.texts.get(manifestPath)!);
  } catch (e) {
    throw new HttpError(400, `imsmanifest.xml could not be read: ${e instanceof Error ? e.message : 'invalid XML'}`);
  }
  if (localName(root) !== 'manifest') throw new HttpError(400, 'imsmanifest.xml has no <manifest>');
  const schema = txt(descendants(root, 'schema')[0]) ?? '';
  if (
    /scorm/i.test(schema) ||
    descendants(root, 'resource').some((r) =>
      /scormtype/i.test(
        Array.from(r.attributes)
          .map((a) => a.name)
          .join(' ')
      )
    )
  ) {
    throw new HttpError(400, 'This looks like a SCORM package. Add it as a SCORM lesson instead.');
  }

  const c = new Collector();
  const resources = new Map<string, Resource>();
  for (const r of descendants(root, 'resource')) {
    const id = r.getAttribute('identifier');
    if (!id) continue;
    const base = (r.parentNode && (r.parentNode as Element).getAttribute?.('xml:base')) || '';
    resources.set(id, {
      id,
      type: r.getAttribute('type') ?? '',
      href: r.getAttribute('href'),
      base: base + (r.getAttribute('xml:base') ?? ''),
    });
  }
  const resolve = (res: Resource, href: string | null) => {
    if (!href) return null;
    const [filePart] = (res.base + href).split(/[?#]/);
    let decoded = filePart;
    try {
      decoded = decodeURIComponent(filePart);
    } catch {
      /* keep as written */
    }
    return safeEntryPath(path.posix.normalize(dir + decoded));
  };

  const modules: PlanModule[] = [];
  const quizzes: PlanQuiz[] = [];
  const used = new Set<string>();
  let lessonCount = 0;
  // Each file is read once, so a small manifest that lists a large page thousands of times costs no more than the page.
  const taken = new Set<string>();
  const readBefore = (file: string, kind: 'lesson' | 'quiz', item: string) => {
    if (taken.has(file)) {
      c.reject({ kind, item, reason: `${lastSegment(file)} is used more than once in the package; it was read only the first time` });
      return true;
    }
    taken.add(file);
    return false;
  };

  const readResource = (res: Resource, title: string): { lesson?: PlanLesson; quiz?: PlanQuiz } | null => {
    const label = title || res.id;
    const type = res.type;
    if (type === 'webcontent' || type === '') {
      if (!res.href) {
        c.reject({ kind: 'lesson', item: label, reason: 'The resource has no page' });
        return null;
      }
      const file = resolve(res, res.href);
      if (!file) {
        c.reject({ kind: 'lesson', item: label, reason: 'The page path is not allowed' });
        return null;
      }
      if (!/\.(html?|xhtml)$/i.test(file)) {
        c.reject({
          kind: 'lesson',
          item: label,
          reason: `${lastSegment(file)} is not a web page; media and documents are not imported (upload them to a lesson instead)`,
        });
        return null;
      }
      if (files.tooLarge.has(file)) {
        c.reject({ kind: 'lesson', item: label, reason: `${lastSegment(file)} is larger than 2 MB` });
        return null;
      }
      const html = files.texts.get(file);
      if (html === undefined) {
        c.reject({ kind: 'lesson', item: label, reason: `${lastSegment(file)} is listed but missing from the package` });
        return null;
      }
      if (readBefore(file, 'lesson', label)) return null;
      const page = htmlToText(html);
      if (page.skipped)
        c.warn({
          kind: 'lesson',
          item: label,
          reason: `${page.skipped} image(s) or embedded item(s) were not imported; only the text was`,
        });
      const body = page.text.slice(0, IMPORT_LIMITS.textBytes);
      if (!body) {
        c.reject({ kind: 'lesson', item: label, reason: 'The page has no text' });
        return null;
      }
      return {
        lesson: {
          title: (title || page.title || lastSegment(file)).slice(0, 255),
          contentType: 'RICHTEXT',
          bodyContent: body,
          mediaUrl: null,
          estimatedMinutes: Math.min(Math.max(Math.round(body.split(/\s+/).length / 200), 1), 120),
        },
      };
    }
    if (/^imswl_xmlv1p\d$/.test(type)) {
      const file = resolve(res, res.href);
      const xml = file ? files.texts.get(file) : undefined;
      if (!file || xml === undefined) {
        c.reject({ kind: 'lesson', item: label, reason: 'The web link file is missing from the package' });
        return null;
      }
      if (readBefore(file, 'lesson', label)) return null;
      try {
        const link = parseXml(xml);
        const url = descendants(link, 'url')[0]?.getAttribute('href') ?? '';
        if (!isHttp(url)) {
          c.reject({ kind: 'lesson', item: label, reason: 'The web link is not an http(s) address' });
          return null;
        }
        const linkTitle = oneLine(txt(descendants(link, 'title')[0]) ?? '');
        return {
          lesson: {
            title: (title || linkTitle || url).slice(0, 255),
            contentType: 'RICHTEXT',
            bodyContent: url,
            mediaUrl: url,
            estimatedMinutes: 5,
          },
        };
      } catch (e) {
        c.reject({ kind: 'lesson', item: label, reason: e instanceof Error ? e.message : 'The web link could not be read' });
        return null;
      }
    }
    if (QTI_ASSESSMENT.test(type)) {
      const file = resolve(res, res.href);
      const xml = file ? files.texts.get(file) : undefined;
      if (!file || xml === undefined) {
        c.reject({ kind: 'quiz', item: label, reason: 'The quiz file is missing from the package (or larger than 2 MB)' });
        return null;
      }
      if (readBefore(file, 'quiz', label)) return null;
      const quiz = parseQti(xml, c, label);
      return quiz ? { quiz } : null;
    }
    const friendly: [RegExp, string][] = [
      [/^imsdt_/, 'discussion topics are not supported'],
      [/^imsbasiclti_/, 'LTI tools are not supported (link them from the LTI settings instead)'],
      [/question-bank/, 'question banks are not supported'],
      [/assignment|associatedcontent/, 'assignments and associated content are not supported'],
      [/^imsqti_xmlv2/, 'QTI 2.x quizzes are not supported'],
    ];
    const why = friendly.find(([re]) => re.test(type))?.[1] ?? 'this kind of resource is not supported';
    c.reject({ kind: 'file', item: label, reason: `Resource type "${type.slice(0, 80)}": ${why}` });
    return null;
  };

  const organization = (() => {
    const orgs = descendants(root, 'organizations')[0];
    const list = orgs ? kids(orgs, 'organization') : [];
    return list.find((o) => o.getAttribute('identifier') === orgs?.getAttribute('default')) ?? list[0] ?? null;
  })();

  const addLesson = (mod: PlanModule, lesson: PlanLesson, label: string) => {
    if (lessonCount >= IMPORT_LIMITS.lessons)
      return c.reject({ kind: 'lesson', item: label, reason: `An import can add at most ${IMPORT_LIMITS.lessons} lessons` });
    mod.lessons.push(lesson);
    lessonCount++;
    c.accept({ kind: 'lesson', item: `${mod.title} / ${lesson.title}` });
  };
  const addQuiz = (quiz: PlanQuiz, label: string) => {
    if (quizzes.length >= IMPORT_LIMITS.quizzes)
      return c.reject({ kind: 'quiz', item: label, reason: `An import can add at most ${IMPORT_LIMITS.quizzes} quizzes` });
    quizzes.push(quiz);
  };
  /** Takes the resource an item points at (if any) into the module. */
  const takeResource = (item: Element, mod: PlanModule, here: string) => {
    const ref = item.getAttribute('identifierref');
    if (ref) {
      const res = resources.get(ref);
      used.add(ref);
      if (!res) c.reject({ kind: 'lesson', item: here || ref, reason: 'The item points at a resource that is not in the manifest' });
      else {
        const got = readResource(res, here.slice(0, 255));
        if (got?.lesson) addLesson(mod, got.lesson, here);
        else if (got?.quiz) addQuiz(got.quiz, here);
      }
    }
  };
  const handleItem = (item: Element, mod: PlanModule, prefix: string) => {
    const itemTitle = oneLine(txt(kid(item, 'title')) ?? '').slice(0, 255);
    const here = prefix ? `${prefix} / ${itemTitle}` : itemTitle;
    takeResource(item, mod, here);
    for (const child of kids(item, 'item')) handleItem(child, mod, here);
  };

  if (!organization) {
    c.warn({ kind: 'file', item: 'imsmanifest.xml', reason: 'No outline (<organization>) found; only the resources were read' });
  } else {
    let top = kids(organization, 'item');
    // "rooted-hierarchy": a single wrapper item holds the real outline.
    if (top.length === 1 && !top[0].getAttribute('identifierref') && kids(top[0], 'item').length) top = kids(top[0], 'item');
    const loose: Element[] = [];
    for (const t of top) {
      const hasKids = kids(t, 'item').length > 0;
      if (!hasKids && t.getAttribute('identifierref')) {
        loose.push(t);
        continue;
      }
      const title = oneLine(txt(kid(t, 'title')) ?? '') || 'Untitled module';
      if (modules.length >= IMPORT_LIMITS.modules) {
        c.reject({ kind: 'module', item: title, reason: `An import can add at most ${IMPORT_LIMITS.modules} modules` });
        continue;
      }
      const mod: PlanModule = { title: title.slice(0, 255), lessons: [] };
      c.accept({ kind: 'module', item: mod.title });
      modules.push(mod);
      takeResource(t, mod, title);
      for (const child of kids(t, 'item')) handleItem(child, mod, '');
    }
    if (loose.length) {
      const mod: PlanModule = { title: oneLine(txt(kid(organization, 'title')) ?? '').slice(0, 255) || 'Imported content', lessons: [] };
      for (const item of loose) handleItem(item, mod, '');
      if (mod.lessons.length) {
        modules.push(mod);
        c.accept({ kind: 'module', item: mod.title });
      }
    }
  }

  // Assessments that exist in the package but are not part of the outline.
  for (const res of resources.values()) {
    if (used.has(res.id) || !QTI_ASSESSMENT.test(res.type)) continue;
    const got = readResource(res, res.id);
    if (got?.quiz) {
      c.warn({ kind: 'quiz', item: got.quiz.title, reason: 'Not in the course outline; imported as a quiz anyway' });
      addQuiz(got.quiz, got.quiz.title);
    }
  }

  const plan: ImportPlan = { modules, quizzes };
  if (plan.modules.length === 0 && plan.quizzes.length === 0)
    throw new HttpError(
      400,
      'Nothing in this cartridge could be imported' + (c.rejected[0] ? `: ${c.rejected[0].item}: ${c.rejected[0].reason}` : '')
    );
  return storable({ plan, report: c.finish(plan) });
}

// ---------------------------------------------------------------------------
// Applying a plan
// ---------------------------------------------------------------------------

export async function applyPlan(tenantId: string, courseId: string, importId: string, plan: ImportPlan, actor: { id: string }) {
  return runInTenantTransaction(
    tenantId,
    async (tx) => {
      // Once only: the preview must still be open and unexpired.
      const claimed = await tx.courseImport.updateMany({
        where: { id: importId, courseId, tenantId, status: 'PREVIEW', expiresAt: { gt: new Date() } },
        data: { status: 'APPLIED', appliedAt: new Date() },
      });
      if (claimed.count !== 1) throw new HttpError(409, 'This import preview was already applied or has expired. Upload the file again.');
      const backup = await writeVersion(tx, { tenantId, courseId, kind: 'PRE_IMPORT', createdById: actor.id });
      const max = await tx.module.aggregate({ where: { courseId }, _max: { orderIndex: true } });
      let order = (max._max.orderIndex ?? -1) + 1;
      let lessons = 0;
      for (const m of plan.modules) {
        await tx.module.create({
          data: {
            courseId,
            title: m.title,
            orderIndex: order++,
            lessons: {
              create: m.lessons.map((l, i) => ({
                title: l.title,
                orderIndex: i,
                contentType: l.contentType as ContentType,
                bodyContent: l.bodyContent,
                mediaUrl: l.mediaUrl,
                estimatedMinutes: l.estimatedMinutes,
              })),
            },
          },
        });
        lessons += m.lessons.length;
      }
      let questions = 0;
      for (const q of plan.quizzes) {
        await tx.quiz.create({
          data: {
            tenantId,
            courseId,
            title: q.title,
            questions: {
              create: q.questions.map((qq, i) => ({
                questionText: qq.text,
                questionType: 'MULTIPLE_CHOICE',
                points: qq.points,
                orderIndex: i,
                optionsJson: qq.options as unknown as Prisma.InputJsonValue,
              })),
            },
          },
        });
        questions += q.questions.length;
      }
      return {
        backupVersionId: backup.id,
        backupVersionNumber: backup.versionNumber,
        modules: plan.modules.length,
        lessons,
        quizzes: plan.quizzes.length,
        questions,
      };
    },
    { timeout: 60_000, maxWait: 10_000 }
  );
}
