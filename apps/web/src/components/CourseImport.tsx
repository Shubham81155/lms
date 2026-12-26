'use client';

import React, { useState } from 'react';
import { FileUp, X } from 'lucide-react';
import { api } from '@/lib/api';
import { useAction, useApiData } from '@/hooks/useApiData';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { Banner } from '@/components/admin/IdentityPanels';
import { uploadFile } from '@/lib/upload';
import { useT } from '@/lib/i18n';

type Item = { kind: string; item: string; reason?: string };
interface Preview {
  id: string;
  format: 'CSV' | 'IMSCC';
  report: {
    accepted: Item[];
    rejected: Item[];
    warnings: Item[];
    counts: { modules: number; lessons: number; quizzes: number; questions: number; rejected: number };
    truncated: boolean;
  };
  outline: { modules: { title: string; lessons: { title: string }[] }[]; quizzes: { title: string; questions: number }[] };
}
interface Applied {
  modules: number;
  lessons: number;
  quizzes: number;
  backupVersionNumber: number;
}

const field =
  'w-full bg-canvas border border-line rounded-xl px-3 py-2 text-xs text-ink placeholder:text-ink-subtle focus:outline-none focus:border-brand';
const smallBtn =
  'px-3 py-1.5 bg-surface hover:bg-raised border border-line text-ink rounded-lg text-[11px] font-semibold disabled:opacity-50';

/** Import a course outline from CSV or an IMS Common Cartridge: preview first, then confirm (POST /courses/:id/imports). */
export const CourseImport: React.FC<{ courseId: string; onClose: () => void; onImported?: () => void }> = ({
  courseId,
  onClose,
  onImported,
}) => {
  const t = useT();
  useEscapeKey(onClose);
  const course = useApiData<{ data: { code: string } }>(`/api/v1/courses/${courseId}`);
  const { busy, error, run } = useAction();
  const [format, setFormat] = useState<'CSV' | 'IMSCC'>('CSV');
  const [csv, setCsv] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);

  const ready = format === 'CSV' ? csv.trim() !== '' || !!file : !!file;

  const makePreview = () =>
    run(async () => {
      let body: Record<string, string>;
      if (format === 'CSV' && !file) body = { format, csv };
      else {
        const up = await uploadFile(file!, 'COURSE_IMPORT', courseId);
        body = { format, fileId: up.id };
      }
      const r = await api.post<{ data: Preview }>(`/api/v1/courses/${courseId}/imports`, body);
      setPreview(r.data);
    });

  const confirm = () =>
    run(async () => {
      const r = await api.post<{ data: Applied }>(`/api/v1/courses/${courseId}/imports/${preview!.id}/confirm`);
      setApplied(r.data);
      setPreview(null);
      onImported?.();
    });

  const reset = () => {
    setApplied(null);
    setPreview(null);
    setCsv('');
    setFile(null);
  };

  const list = (items: Item[]) => (
    <ul className="max-h-40 overflow-y-auto list-disc pl-5 text-ink-muted">
      {items.map((i, k) => (
        <li key={k}>
          {i.item}
          {i.reason ? `: ${i.reason}` : ''}
        </li>
      ))}
    </ul>
  );

  return (
    <div
      className="pop-overlay fixed inset-0 z-50 bg-canvas/85 backdrop-blur-md flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="course-import-h"
    >
      <div className="bg-surface border border-line rounded-3xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="bg-canvas border-b border-line px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <FileUp className="h-5 w-5 text-brand-fg" />
            <h3 id="course-import-h" className="font-bold text-sm text-ink">
              {course.data ? t('imp.title', { code: course.data.data.code }) : t('imp.titleFallback')}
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

        <div className="p-6 space-y-4 overflow-y-auto text-xs">
          {error && <Banner kind="error">{error}</Banner>}
          {applied ? (
            <div className="space-y-3">
              <Banner kind="ok">
                {t('imp.done', {
                  modules: t.number(applied.modules),
                  lessons: t.number(applied.lessons),
                  quizzes: t.number(applied.quizzes),
                  n: t.number(applied.backupVersionNumber),
                })}
              </Banner>
              <div className="flex justify-end gap-2">
                <button type="button" className={smallBtn} onClick={reset}>
                  {t('imp.again')}
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 bg-brand hover:bg-brand-hover text-on-brand rounded-xl text-xs font-bold"
                >
                  {t('builder.copy.done')}
                </button>
              </div>
            </div>
          ) : preview ? (
            <div className="space-y-3">
              <div className="font-bold text-ink">{t('imp.previewHeading')}</div>
              <p className="text-ink">
                {t('imp.counts', {
                  modules: t.number(preview.report.counts.modules),
                  lessons: t.number(preview.report.counts.lessons),
                  quizzes: t.number(preview.report.counts.quizzes),
                  questions: t.number(preview.report.counts.questions),
                })}
              </p>
              <div className="rounded-xl border border-line bg-canvas p-3 space-y-1">
                <div className="font-semibold text-ink">{t('imp.accepted')}</div>
                <ul className="max-h-40 overflow-y-auto text-ink-muted">
                  {preview.outline.modules.map((m, k) => (
                    <li key={k}>
                      <span className="font-semibold text-ink">{m.title}</span>
                      {m.lessons.length > 0 && `: ${m.lessons.map((l) => l.title).join(', ')}`}
                    </li>
                  ))}
                  {preview.outline.quizzes.map((q, k) => (
                    <li key={`q${k}`}>{t('imp.quizLine', { title: q.title, n: t.number(q.questions) })}</li>
                  ))}
                </ul>
              </div>
              {preview.report.rejected.length > 0 && (
                <div className="rounded-xl border border-line bg-canvas p-3 space-y-1">
                  <div className="font-semibold text-ink">{t('imp.rejected', { n: t.number(preview.report.counts.rejected) })}</div>
                  {list(preview.report.rejected)}
                </div>
              )}
              {preview.report.warnings.length > 0 && (
                <div className="rounded-xl border border-line bg-canvas p-3 space-y-1">
                  <div className="font-semibold text-ink">{t('imp.warnings')}</div>
                  {list(preview.report.warnings)}
                </div>
              )}
              {preview.report.truncated && <p className="text-ink-subtle">{t('imp.truncated')}</p>}
              <p className="text-ink-subtle">{t('imp.expires')}</p>
              <div className="flex justify-end gap-2">
                <button type="button" className={smallBtn} onClick={() => setPreview(null)}>
                  {t('builder.common.cancel')}
                </button>
                <button
                  type="button"
                  onClick={confirm}
                  disabled={busy || (preview.report.counts.modules === 0 && preview.report.counts.quizzes === 0)}
                  className="px-4 py-2 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-xl text-xs font-bold"
                >
                  {busy ? t('imp.confirming') : t('imp.confirm')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="text-ink-muted">{t('imp.intro')}</p>
              <fieldset className="space-y-1.5">
                <legend className="font-semibold text-ink-muted">{t('imp.formatLabel')}</legend>
                <div className="flex gap-4">
                  {(['CSV', 'IMSCC'] as const).map((f) => (
                    <label key={f} className="flex items-center gap-1.5 text-ink">
                      <input
                        type="radio"
                        name="import-format"
                        checked={format === f}
                        onChange={() => {
                          setFormat(f);
                          setFile(null);
                        }}
                      />
                      {t(`imp.format.${f}`)}
                    </label>
                  ))}
                </div>
              </fieldset>
              <p className="text-ink-muted">{t(format === 'CSV' ? 'imp.csvHelp' : 'imp.imsccHelp')}</p>
              {format === 'CSV' && (
                <label className="block space-y-1.5">
                  <span className="font-semibold text-ink-muted">{t('imp.csvText')}</span>
                  <textarea
                    className={`${field} font-mono h-32`}
                    value={csv}
                    placeholder={t('imp.csvPlaceholder')}
                    disabled={!!file}
                    onChange={(e) => setCsv(e.target.value)}
                  />
                </label>
              )}
              <label className="block space-y-1.5">
                <span className="font-semibold text-ink-muted">{format === 'CSV' ? t('imp.chooseFile') : t('imp.format.IMSCC')}</span>
                <input
                  type="file"
                  className={field}
                  accept={format === 'CSV' ? '.csv,text/csv' : '.imscc,.zip,application/zip'}
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
              </label>
              {file && <p className="text-ink-subtle">{t('imp.fileName', { name: file.name })}</p>}
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={makePreview}
                  disabled={busy || !ready}
                  className="px-4 py-2 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-xl text-xs font-bold"
                >
                  {busy ? t('imp.previewing') : t('imp.preview')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
