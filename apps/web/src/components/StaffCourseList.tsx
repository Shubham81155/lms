'use client';

import React from 'react';
import {
  BookOpen,
  CalendarDays,
  ChevronDown,
  ClipboardCheck,
  ClipboardList,
  Copy,
  FileCheck,
  FileUp,
  History,
  Megaphone,
  MessageSquare,
  Settings2,
  Users,
  Video,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui';
import { useStaffCourses, type StaffCourse } from '@/hooks/useStaffCourses';
import { useT } from '@/lib/i18n';

/** The per-course tools a dashboard can open. */
export type CourseTool =
  | 'content'
  | 'settings'
  | 'copy'
  | 'versions'
  | 'import'
  | 'announcements'
  | 'learners'
  | 'assessments'
  | 'grading'
  | 'gradebook'
  | 'forum'
  | 'live'
  | 'calendar';

type ToolDef = { key: CourseTool; label: string; icon: LucideIcon; editorsOnly?: boolean };

const TOOLS: ToolDef[] = [
  { key: 'content', label: 'Content', icon: BookOpen, editorsOnly: true },
  { key: 'settings', label: 'Settings', icon: Settings2, editorsOnly: true },
  { key: 'copy', label: 'Copy', icon: Copy, editorsOnly: true },
  { key: 'versions', label: 'Versions', icon: History },
  { key: 'import', label: 'Import', icon: FileUp, editorsOnly: true },
  { key: 'announcements', label: 'Announce', icon: Megaphone },
  { key: 'learners', label: 'Learners', icon: Users },
  { key: 'assessments', label: 'Quizzes & assignments', icon: ClipboardList },
  { key: 'grading', label: 'Grade submissions', icon: ClipboardCheck },
  { key: 'gradebook', label: 'Gradebook', icon: FileCheck },
  { key: 'forum', label: 'Forum', icon: MessageSquare },
  { key: 'live', label: 'Live classes', icon: Video },
  { key: 'calendar', label: 'Calendar', icon: CalendarDays },
];

/** The tools shown as buttons on each card, in order of preference; the rest go in the "More" menu. */
const PRIMARY_ORDER: CourseTool[] = ['content', 'grading', 'gradebook', 'learners', 'assessments'];
const PRIMARY_COUNT = 2;

function splitTools(shown: ToolDef[]) {
  const primaryKeys = PRIMARY_ORDER.filter((k) => shown.some((tool) => tool.key === k)).slice(0, PRIMARY_COUNT);
  const primary = primaryKeys.map((k) => shown.find((tool) => tool.key === k)!);
  const secondary = shown.filter((tool) => !primaryKeys.includes(tool.key));
  return { primary, secondary };
}

const STATUS_STYLE: Record<StaffCourse['status'], string> = {
  PUBLISHED: 'bg-success/10 text-success border-success/30',
  DRAFT: 'bg-accent/10 text-accent border-accent/30',
  ARCHIVED: 'bg-canvas text-ink-subtle border-line',
};

/** A "More" button that opens a menu of the remaining course tools (menu-button pattern, keyboard operable). */
const CourseToolsMenu: React.FC<{ tools: ToolDef[]; code: string; onPick: (key: CourseTool) => void }> = ({ tools, code, onPick }) => {
  const t = useT();
  const [open, setOpen] = React.useState(false);
  const wrapRef = React.useRef<HTMLDivElement>(null);
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  const itemRefs = React.useRef<(HTMLButtonElement | null)[]>([]);
  const focusOnOpen = React.useRef<'first' | 'last'>('first');
  const menuId = React.useId();

  const close = React.useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
    (focusOnOpen.current === 'last' ? items[items.length - 1] : items[0])?.focus();
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [open, close]);

  const onButtonKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      focusOnOpen.current = e.key === 'ArrowUp' ? 'last' : 'first';
      setOpen(true);
    }
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => {
      e.preventDefault();
      items[(to + items.length) % items.length]?.focus();
    };
    if (e.key === 'ArrowDown') move(i + 1);
    else if (e.key === 'ArrowUp') move(i - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(items.length - 1);
    else if (e.key === 'Escape') {
      // Keep the Escape from also closing a dialog or the page-level handler.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'Tab') close(false);
  };

  return (
    <div ref={wrapRef} className="relative ml-auto">
      <Button
        ref={buttonRef}
        variant="ghost"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t('teach.courses.moreAria', { code })}
        onClick={() => {
          focusOnOpen.current = 'first';
          setOpen((o) => !o);
        }}
        onKeyDown={onButtonKey}
        className="hover:border-brand/40"
      >
        {t('teach.courses.more')}
        <ChevronDown className={`h-3.5 w-3.5 text-ink-muted transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
      </Button>
      {open && (
        <div
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label={t('teach.courses.moreAria', { code })}
          onKeyDown={onMenuKey}
          className="absolute right-0 top-full mt-1.5 z-30 w-56 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-1 shadow-xl"
        >
          {tools.map(({ key, label: englishLabel, icon: Icon }, i) => (
            <button
              key={key}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                close(true);
                onPick(key);
              }}
              className="w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-semibold text-ink hover:bg-raised focus:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/60"
            >
              <Icon className="h-4 w-4 text-ink-muted" aria-hidden="true" />
              {t.dyn(`builder.tool.${key}`, englishLabel)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

interface StaffCourseListProps {
  title: string;
  /** Instructors and administrators may change content and settings; teaching assistants may not. */
  canEdit: boolean;
  /** Tools this page can open; others are not shown, so a button never does nothing. */
  tools: CourseTool[];
  onOpen: (tool: CourseTool, courseId: string) => void;
  emptyText: string;
  /** Changes when a course is created elsewhere, to refresh the list. */
  refreshKey?: number;
}

/** The courses a staff member works with, each with its own tools, so every tool opens on the right course. */
export const StaffCourseList: React.FC<StaffCourseListProps> = ({ title, canEdit, tools, onOpen, emptyText, refreshKey }) => {
  const t = useT();
  const { courses, isLoading, error, reload } = useStaffCourses();
  React.useEffect(() => {
    if (refreshKey) reload();
  }, [refreshKey, reload]);

  const shown = TOOLS.filter((tool) => tools.includes(tool.key) && (canEdit || !tool.editorsOnly));
  const { primary, secondary } = splitTools(shown);

  return (
    <section className="space-y-4" aria-labelledby="staff-courses-h">
      <div className="flex items-center justify-between">
        <h2 id="staff-courses-h" className="text-lg font-bold text-ink flex items-center gap-2">
          <BookOpen className="h-5 w-5 text-brand-fg" />
          {title}
        </h2>
        {!isLoading && <span className="text-xs text-ink-muted">{t.plural('builder.staff.courses', courses.length)}</span>}
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      {isLoading && <p className="text-xs text-ink-subtle">{t('builder.staff.loading')}</p>}
      {!isLoading && !error && courses.length === 0 && (
        <p className="rounded-2xl border border-dashed border-line p-8 text-center text-xs text-ink-muted">{emptyText}</p>
      )}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {courses.map((c) => (
          <article key={c.id} className="bg-surface border border-line rounded-2xl p-5 flex flex-col gap-4 shadow-sm">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="max-w-full truncate text-xs font-bold px-2 py-0.5 rounded-lg bg-brand/15 text-brand-fg border border-brand/40">
                  {c.code}
                </span>
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${STATUS_STYLE[c.status]}`}>
                  {t.dyn(`builder.statusWord.${c.status}`, c.status.toLowerCase())}
                </span>
              </div>
              <h3 className="mt-1.5 font-bold text-sm text-ink truncate" title={c.title}>
                {c.title}
              </h3>
              <p className="text-[11px] text-ink-muted">
                {t.plural('builder.staff.learners', c.enrollmentCount)} · {t.plural('builder.staff.modules', c.moduleCount)}
              </p>
            </div>
            <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line pt-4">
              {primary.map(({ key, label: englishLabel, icon: Icon }) => {
                const label = t.dyn(`builder.tool.${key}`, englishLabel);
                return (
                  <Button
                    key={key}
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpen(key, c.id)}
                    className="hover:border-brand/40"
                    aria-label={t('builder.staff.toolAria', { label, code: c.code })}
                  >
                    <Icon className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                    {label}
                  </Button>
                );
              })}
              {secondary.length > 0 && <CourseToolsMenu tools={secondary} code={c.code} onPick={(key) => onOpen(key, c.id)} />}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
};
