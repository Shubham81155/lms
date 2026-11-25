'use client';

import React, { useId, useMemo, useState } from 'react';
import { Brain, ChevronDown, FileCheck, Megaphone, Sparkles } from 'lucide-react';
import { timeAgoText } from '@/lib/relativeTime';
import { useT } from '@/lib/i18n';
import type { AnnouncementItem, TodoItem } from './types';

/** How many to-do items show before the "Show all" toggle. */
const TODO_PREVIEW = 4;

/** Most urgent first: overdue, attempts in progress, then by due date; not-yet-open and submitted work last. */
const todoRank = (i: TodoItem) =>
  i.submitted ? 5 : i.overdue ? 0 : i.hasOpenAttempt ? 1 : i.opensAt && new Date(i.opensAt) > new Date() ? 4 : i.dueAt ? 2 : 3;
const todoTime = (i: TodoItem) => {
  const d = i.dueAt ?? i.opensAt;
  return d ? new Date(d).getTime() : Number.POSITIVE_INFINITY;
};
const sortTodo = (items: TodoItem[]) => [...items].sort((a, b) => todoRank(a) - todoRank(b) || todoTime(a) - todoTime(b));

export const StudentTodoSidebar: React.FC<{
  todoItems: TodoItem[] | null;
  todoLoading: boolean;
  todoError: string | null;
  announcements: AnnouncementItem[];
  aiEnabled: boolean;
  onOpenQuiz: (quizId: string) => void;
  onOpenAssignments: (courseId: string) => void;
  onOpenAnnouncements: (course: { id: string; label: string }) => void;
  onOpenAiTutor: () => void;
}> = ({
  todoItems,
  todoLoading,
  todoError,
  announcements,
  aiEnabled,
  onOpenQuiz,
  onOpenAssignments,
  onOpenAnnouncements,
  onOpenAiTutor,
}) => {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const sorted = useMemo(() => sortTodo(todoItems ?? []), [todoItems]);
  const hidden = Math.max(0, sorted.length - TODO_PREVIEW);
  const visible = showAll ? sorted : sorted.slice(0, TODO_PREVIEW);
  return (
    <div className="space-y-6">
      <div id="exams-section" className="bg-surface border border-line rounded-2xl p-5 space-y-4 shadow-lg scroll-mt-20">
        <div className="flex items-center justify-between border-b border-line pb-3">
          <div className="flex items-center gap-2 text-sm font-bold text-ink">
            <FileCheck className="h-4 w-4 text-brand-fg" />
            <span>{t('student.todo.title')}</span>
          </div>
          <span className="text-[11px] text-ink-subtle">{todoItems ? t('student.todo.count', { count: todoItems.length }) : ''}</span>
        </div>

        <div className="space-y-3">
          {todoLoading && <p className="text-xs text-ink-subtle">{t('common.loading')}</p>}
          {todoError && (
            <p role="alert" className="text-xs text-danger">
              {todoError}
            </p>
          )}
          {todoItems && todoItems.length === 0 && <p className="text-xs text-ink-subtle text-center p-4">{t('student.allCaughtUp')}</p>}
          <ul id={listId} className="space-y-3">
            {visible.map((item) => {
              const quiz = item.type === 'QUIZ';
              return (
                <li key={`${item.type}-${item.id}`}>
                  <button
                    onClick={() => (quiz ? onOpenQuiz(item.id) : onOpenAssignments(item.course.id))}
                    className="w-full text-left p-3 bg-canvas hover:bg-surface/90 rounded-xl border border-line/80 hover:border-brand/50 space-y-2 transition-all group shadow-sm"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 break-words text-xs font-bold text-ink group-hover:text-brand-fg transition-colors">
                        {item.title}
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap text-[10px] px-2 py-0.5 rounded-full border font-semibold ${quiz ? (item.requireProctoring ? 'bg-danger/10 text-danger border-danger/30' : 'bg-orchid/15 text-orchid border-orchid/30') : 'bg-brand/15 text-brand-fg border-brand/30'}`}
                      >
                        {quiz
                          ? item.requireProctoring
                            ? t('student.badge.proctored')
                            : t('student.badge.quiz')
                          : t('student.badge.assignment')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-ink-muted">
                      <span className="min-w-0 truncate">
                        {item.course.code} · {item.course.title}
                      </span>
                      <span className={`shrink-0 ${item.overdue ? 'text-danger font-medium' : 'text-accent font-medium'}`}>
                        {item.submitted
                          ? t('student.todo.submitted')
                          : item.overdue
                            ? t('student.todo.overdue')
                            : item.opensAt
                              ? t('student.todo.opens', { date: t.date(item.opensAt) })
                              : item.dueAt
                                ? t(item.extended ? 'student.todo.dueExtended' : 'student.todo.due', { date: t.date(item.dueAt) })
                                : quiz
                                  ? item.hasOpenAttempt
                                    ? t('student.todo.inProgress')
                                    : t.plural('student.todo.attemptsLeft', item.attemptsRemaining ?? 0)
                                  : ''}
                      </span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
          {hidden > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              {!showAll && (
                <span className="text-[11px] text-ink-muted">{t('work.todo.nextUp', { shown: TODO_PREVIEW, count: sorted.length })}</span>
              )}
              <button
                type="button"
                aria-expanded={showAll}
                aria-controls={listId}
                onClick={() => setShowAll((v) => !v)}
                className="ml-auto px-3 py-1.5 rounded-lg border border-line bg-canvas hover:border-brand/50 text-xs font-semibold text-brand-fg flex items-center gap-1.5"
              >
                {showAll ? t('work.todo.showFewer') : t('work.todo.showAll', { count: sorted.length })}
                <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showAll ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </div>

      {announcements.length > 0 && (
        <div className="bg-surface border border-line rounded-2xl p-5 space-y-3 shadow-lg">
          <div className="flex items-center gap-2 text-sm font-bold text-ink border-b border-line pb-3">
            <Megaphone className="h-4 w-4 text-brand-fg" />
            <span>{t('student.announcements')}</span>
          </div>
          {announcements.map((a) => (
            <button
              key={a.id}
              onClick={() => onOpenAnnouncements({ id: a.course.id, label: a.course.code })}
              className="w-full text-left p-3 bg-canvas hover:bg-surface/90 rounded-xl border border-line/80 hover:border-brand/50 space-y-1"
            >
              <div className="flex items-center justify-between gap-2 text-[10px] text-ink-subtle">
                <span className="font-bold">{a.course.code}</span>
                <span>{timeAgoText(t, a.createdAt)}</span>
              </div>
              <div className="text-xs font-bold text-ink">{a.title}</div>
              <p className="text-[11px] text-ink-muted line-clamp-2">{a.body}</p>
            </button>
          ))}
        </div>
      )}

      {aiEnabled && (
        <div className="bg-gradient-to-br from-brand/15 via-brand/10 to-surface border border-brand/30 rounded-2xl p-5 space-y-3 shadow-lg">
          <div className="flex items-center gap-2 text-brand-fg font-bold text-sm">
            <Sparkles className="h-4 w-4 text-brand-fg" />
            <span>{t('student.tutor')}</span>
          </div>
          <p className="text-xs text-ink leading-relaxed">{t('work.tutor.blurb')}</p>
          <button
            onClick={onOpenAiTutor}
            className="w-full py-2.5 bg-brand hover:bg-brand-hover text-on-brand rounded-xl text-xs font-bold transition-all shadow-md shadow-brand/20 flex items-center justify-center gap-1.5"
          >
            <Brain className="h-4 w-4" />
            <span>{t('student.askTutor')}</span>
          </button>
        </div>
      )}
    </div>
  );
};
