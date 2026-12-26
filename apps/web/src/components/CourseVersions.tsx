'use client';

import React, { useState } from 'react';
import { History, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAction, useApiData } from '@/hooks/useApiData';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { Banner } from '@/components/admin/IdentityPanels';
import { useT } from '@/lib/i18n';

interface Version {
  id: string;
  versionNumber: number;
  kind: string;
  label: string | null;
  moduleCount: number;
  lessonCount: number;
  createdAt: string;
}
type Ref = { id: string; title: string; module?: string; fields?: string[] };
interface Diff {
  course: { changed: string[] };
  modules: { added: Ref[]; removed: Ref[]; changed: Ref[] };
  lessons: { added: Ref[]; removed: Ref[]; changed: Ref[] };
  quizzes: { added: number; removed: number };
  assignments: { added: number; removed: number };
  summary: Record<string, number>;
  truncated: boolean;
}
interface Restored {
  backupVersionNumber: number;
  keptLessonsWithProgress: number;
  statusChanged: boolean;
}

const field =
  'w-full bg-canvas border border-line rounded-xl px-3 py-2 text-xs text-ink placeholder:text-ink-subtle focus:outline-none focus:border-brand';
const smallBtn =
  'px-3 py-1.5 bg-surface hover:bg-raised border border-line text-ink rounded-lg text-[11px] font-semibold disabled:opacity-50';

/** Saved versions of a course: save one, compare with the course today, restore (GET/POST /courses/:id/versions). */
export const CourseVersions: React.FC<{ courseId: string; canEdit: boolean; onClose: () => void; onChanged?: () => void }> = ({
  courseId,
  canEdit,
  onClose,
  onChanged,
}) => {
  const t = useT();
  useEscapeKey(onClose);
  const course = useApiData<{ data: { code: string; status: string } }>(`/api/v1/courses/${courseId}`);
  const list = useApiData<{ data: Version[] }>(`/api/v1/courses/${courseId}/versions`);
  const { busy, error, run } = useAction();
  const [label, setLabel] = useState('');
  const [note, setNote] = useState<string[]>([]);
  const [open, setOpen] = useState<{ id: string; diff: Diff } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const code = course.data?.data.code;
  const published = course.data?.data.status === 'PUBLISHED';

  const save = () =>
    run(async () => {
      const r = await api.post<{ data: Version }>(`/api/v1/courses/${courseId}/versions`, label.trim() ? { label: label.trim() } : {});
      setLabel('');
      setNote([t('ver.saved', { n: t.number(r.data.versionNumber) })]);
      await list.reload();
    });

  const compare = (id: string) =>
    run(async () => {
      if (open?.id === id) return setOpen(null);
      const r = await api.get<{ data: { diff: Diff } }>(`/api/v1/courses/${courseId}/versions/${id}/diff`);
      setOpen({ id, diff: r.data.diff });
    });

  const restore = (id: string) =>
    run(async () => {
      const r = await api.post<{ data: Restored }>(`/api/v1/courses/${courseId}/versions/${id}/restore`);
      setConfirming(null);
      setOpen(null);
      setNote([
        t('ver.restored', { n: t.number(r.data.backupVersionNumber) }),
        ...(r.data.keptLessonsWithProgress ? [t('ver.restoredKept', { count: t.number(r.data.keptLessonsWithProgress) })] : []),
        ...(r.data.statusChanged ? [t('ver.restoredDraft')] : []),
      ]);
      await Promise.all([list.reload(), course.reload()]);
      onChanged?.();
    });

  const fieldNames = (fields: string[]) => fields.map((f) => t.dyn(`ver.field.${f}`, f)).join(', ');
  const group = (title: string, kind: string, items: Ref[]) =>
    items.length > 0 && (
      <div>
        <div className="font-semibold text-ink">{title}</div>
        <ul className="list-disc pl-5 text-ink-muted">
          {items.map((i) => (
            <li key={`${kind}-${i.id}`}>
              {kind}: {i.title}
              {i.module ? ` ${t('ver.diff.in', { module: i.module })}` : ''}
              {i.fields ? ` (${fieldNames(i.fields)})` : ''}
            </li>
          ))}
        </ul>
      </div>
    );

  const renderDiff = (d: Diff) => {
    const none =
      Object.values(d.summary).every((n) => n === 0) &&
      !d.quizzes.added &&
      !d.quizzes.removed &&
      !d.assignments.added &&
      !d.assignments.removed;
    const mod = t('ver.diff.module');
    const les = t('ver.diff.lesson');
    return (
      <div className="mt-3 space-y-2 rounded-xl border border-line bg-canvas p-3 text-[11px]">
        <div className="font-bold text-ink">{t('ver.diff.heading')}</div>
        {none && <p className="text-ink-muted">{t('ver.diff.none')}</p>}
        {d.course.changed.length > 0 && (
          <p className="text-ink-muted">{t('ver.diff.settings', { fields: fieldNames(d.course.changed) })}</p>
        )}
        {group(`${t('ver.diff.added')}: ${mod}`, mod, d.modules.added)}
        {group(`${t('ver.diff.removed')}: ${mod}`, mod, d.modules.removed)}
        {group(`${t('ver.diff.changed')}: ${mod}`, mod, d.modules.changed)}
        {group(`${t('ver.diff.added')}: ${les}`, les, d.lessons.added)}
        {group(`${t('ver.diff.removed')}: ${les}`, les, d.lessons.removed)}
        {group(`${t('ver.diff.changed')}: ${les}`, les, d.lessons.changed)}
        {(d.quizzes.added > 0 || d.quizzes.removed > 0) && (
          <p className="text-ink-muted">
            {t('ver.diff.quizzes', { added: t.number(d.quizzes.added), removed: t.number(d.quizzes.removed) })}
          </p>
        )}
        {(d.assignments.added > 0 || d.assignments.removed > 0) && (
          <p className="text-ink-muted">
            {t('ver.diff.assignments', { added: t.number(d.assignments.added), removed: t.number(d.assignments.removed) })}
          </p>
        )}
        {d.truncated && <p className="text-ink-subtle">{t('ver.diff.truncated')}</p>}
      </div>
    );
  };

  return (
    <div
      className="pop-overlay fixed inset-0 z-50 bg-canvas/85 backdrop-blur-md flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="course-versions-h"
    >
      <div className="bg-surface border border-line rounded-3xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="bg-canvas border-b border-line px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <History className="h-5 w-5 text-brand-fg" />
            <h3 id="course-versions-h" className="font-bold text-sm text-ink">
              {code ? t('ver.title', { code }) : t('ver.titleFallback')}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('builder.common.close')}
            className="p-1 rounded-xl hover:bg-raised text-ink-muted hover:text-ink"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-4 overflow-y-auto">
          <p className="text-xs text-ink-muted">{t('ver.intro')}</p>
          {(error || list.error) && <Banner kind="error">{error ?? list.error}</Banner>}
          {note.map((n) => (
            <Banner key={n} kind="ok">
              {n}
            </Banner>
          ))}

          {canEdit && (
            <div className="flex items-end gap-2">
              <label className="flex-1 space-y-1.5">
                <span className="text-xs font-semibold text-ink-muted">{t('ver.labelField')}</span>
                <input className={field} value={label} maxLength={120} onChange={(e) => setLabel(e.target.value)} />
              </label>
              <button
                type="button"
                onClick={save}
                disabled={busy}
                className="px-4 py-2 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-xl text-xs font-bold"
              >
                {busy ? t('ver.saving') : t('ver.save')}
              </button>
            </div>
          )}

          {!list.data && !list.error && <p className="text-xs text-ink-muted">{t('builder.common.loading')}</p>}
          {list.data?.data.length === 0 && <p className="text-xs text-ink-subtle">{t('ver.empty')}</p>}
          <ul className="space-y-2">
            {(list.data?.data ?? []).map((v) => (
              <li key={v.id} className="rounded-2xl border border-line p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 text-xs">
                    <div className="font-semibold text-ink">
                      {t('ver.versionN', { n: t.number(v.versionNumber) })}
                      {v.label ? ` · ${v.label}` : ''}
                    </div>
                    <div className="text-[11px] text-ink-muted">
                      {t.dyn(`ver.kind.${v.kind}`, v.kind)} ·{' '}
                      {t('ver.counts', { modules: t.number(v.moduleCount), lessons: t.number(v.lessonCount) })} ·{' '}
                      {new Date(v.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className={smallBtn}
                      disabled={busy}
                      onClick={() => compare(v.id)}
                      aria-expanded={open?.id === v.id}
                    >
                      {open?.id === v.id ? t('ver.hideDiff') : t('ver.compare')}
                    </button>
                    {canEdit && confirming !== v.id && (
                      <button type="button" className={smallBtn} disabled={busy} onClick={() => setConfirming(v.id)}>
                        {t('ver.restore')}
                      </button>
                    )}
                  </div>
                </div>
                {confirming === v.id && (
                  <div
                    className="mt-3 rounded-xl border border-line bg-canvas p-3 text-xs text-ink"
                    role="alertdialog"
                    aria-label={t('ver.restore')}
                  >
                    <p>{t(published ? 'ver.confirmRestorePublished' : 'ver.confirmRestore', { n: t.number(v.versionNumber) })}</p>
                    <div className="mt-2 flex justify-end gap-2">
                      <button type="button" className={smallBtn} onClick={() => setConfirming(null)}>
                        {t('builder.common.cancel')}
                      </button>
                      <button
                        type="button"
                        className="px-3 py-1.5 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-lg text-[11px] font-bold"
                        disabled={busy}
                        onClick={() => restore(v.id)}
                      >
                        {busy ? t('ver.restoring') : t('ver.yes')}
                      </button>
                    </div>
                  </div>
                )}
                {open?.id === v.id && renderDiff(open.diff)}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
};
