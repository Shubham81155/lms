'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AttemptReview } from './AttemptReview';
import { AlertTriangle, Camera, CheckCircle2, Clock, Mic, ShieldAlert, X } from 'lucide-react';
import { api } from '@/lib/api';
import { errorMessage, useAction } from '@/hooks/useApiData';
import { useMediaProctor } from '@/hooks/useMediaProctor';
import { RichText, useT } from '@/lib/i18n';
import { Banner } from '@/components/admin/IdentityPanels';
import {
  AnswerValue,
  IntegrityKind,
  integrityLabel,
  QuizQuestionView,
  SEVERITY,
  buildAnswers,
  clearDrafts,
  choicesFor,
  formatClock,
  isAnswered,
  loadDraft,
  remainingSeconds,
  saveDraft,
  unanswered,
} from '@/lib/quiz';

interface QuizView {
  id: string;
  title: string;
  timeLimitMins: number | null;
  maxAttempts: number;
  passingPercent: number;
  requireProctoring: boolean;
  /** With requireProctoring: watched in this browser; only events are sent. */
  proctorCamera?: boolean;
  proctorMicrophone?: boolean;
  attemptsRemaining: number;
  /** Learners only: an attempt is under way and can be continued. */
  hasOpenAttempt?: boolean;
  /** Learners only: `questions` stays empty until the attempt starts when the quiz is timed. */
  questionCount?: number;
  course?: { code: string; title: string };
  questions: QuizQuestionView[];
}
interface Attempt {
  submissionId: string;
  expiresAt: string | null;
  serverTime: string;
  resumed: boolean;
}
interface Result {
  submissionId: string;
  score: number;
  maxScore: number;
  percentage: number;
  passed: boolean;
  attemptsRemaining: number;
  pendingManualGrading: boolean;
}

/** A notice kept as a kind rather than text, so it follows the language when it is drawn. */
type Notice = { kind: 'auto' } | { kind: 'event'; event: IntegrityKind };

const btn = 'px-4 py-2 bg-brand hover:bg-brand-hover disabled:opacity-50 text-on-brand rounded-xl text-xs font-bold transition-all';
const ghost =
  'px-3 py-1.5 bg-surface hover:bg-raised border border-line text-ink rounded-lg text-[11px] font-semibold transition-colors disabled:opacity-50';
const field = 'w-full bg-canvas border border-line rounded-xl px-3 py-2 text-xs text-ink focus:outline-none focus:border-brand';

/**
 * Takes a real quiz from the API: starts an attempt (which starts the clock), keeps the countdown,
 * and submits for grading. For proctored quizzes it reports tab switches, leaving full screen and
 * copy/paste to the proctoring endpoint as the attempt runs, and, when the quiz asks for them, what the
 * camera and microphone pick up (a missing face, a second face, sustained sound). Those are signals for a
 * reviewer; no image or sound leaves the browser.
 */
export const QuizTaker: React.FC<{ quizId: string; onClose: () => void; onFinished?: (r: Result) => void }> = ({
  quizId,
  onClose,
  onFinished,
}) => {
  const t = useT();
  const tRef = useRef(t); // the load effect should not re-run when only the language changes
  tRef.current = t;
  const [quiz, setQuiz] = useState<QuizView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [values, setValues] = useState<Record<string, AnswerValue>>({});
  const [index, setIndex] = useState(0);
  const [left, setLeft] = useState<number | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [events, setEvents] = useState(0);
  const [showReview, setShowReview] = useState(false);
  const { busy, error, run, clearError } = useAction();

  // Refs let the long-lived event listeners see current values without being re-registered.
  const attemptRef = useRef<Attempt | null>(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  const submittedRef = useRef(false);
  const autoTries = useRef({ count: 0, at: 0 });
  /** Server clock minus this computer's, which may be wrong by minutes. */
  const clockOffset = useRef(0);
  const lastEvent = useRef<Record<string, number>>({});

  useEffect(() => {
    let alive = true;
    api
      .get<{ data: QuizView }>(`/api/v1/quizzes/${quizId}`)
      .then((r) => alive && setQuiz(r.data))
      .catch((e) => alive && setLoadError(errorMessage(e, tRef.current('learn.quiz.loadFailed'))));
    return () => {
      alive = false;
    };
  }, [quizId]);

  const submit = useCallback(
    (auto = false) =>
      run(async () => {
        if (!quiz || submittedRef.current) return;
        submittedRef.current = true;
        try {
          const r = await api.post<{ data: Result }>(`/api/v1/quizzes/${quiz.id}/submit`, {
            answers: buildAnswers(quiz.questions, valuesRef.current),
          });
          if (attemptRef.current) clearDrafts(attemptRef.current.submissionId);
          attemptRef.current = null;
          setResult(r.data);
          if (auto) setNotice({ kind: 'auto' });
          onFinished?.(r.data);
          if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
        } catch (e) {
          submittedRef.current = false; // allow a retry
          throw e;
        }
      }),
    [quiz, run, onFinished]
  );

  // Countdown. When it reaches zero the attempt is submitted with what has been answered.
  useEffect(() => {
    if (!attempt || result) return;
    const tick = () => {
      const now = Date.now();
      const s = remainingSeconds(attempt.expiresAt, now + clockOffset.current);
      setLeft(s);
      // The server accepts answers for 30 seconds after the limit, so a failed try is repeated within that time.
      const tries = autoTries.current;
      if (s === 0 && !submittedRef.current && tries.count < 5 && now - tries.at >= 5000) {
        autoTries.current = { count: tries.count + 1, at: now };
        submit(true);
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [attempt, result, submit]);

  // Keep the answers in this browser until they are submitted, and warn before the page is left.
  useEffect(() => {
    if (attempt && !result) saveDraft(attempt.submissionId, values);
  }, [attempt, result, values]);
  useEffect(() => {
    if (!attempt || result) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [attempt, result]);

  // Integrity events, only while a proctored attempt is open.
  const report = useCallback((kind: IntegrityKind) => {
    const a = attemptRef.current;
    if (!a) return;
    const now = Date.now();
    if (now - (lastEvent.current[kind] ?? 0) < 1500) return; // one physical action can fire several events
    lastEvent.current[kind] = now;
    setEvents((n) => n + 1);
    setNotice({ kind: 'event', event: kind });
    api
      .post('/api/v1/proctoring/events', { submissionId: a.submissionId, eventType: kind, severity: SEVERITY[kind] })
      .catch(() => undefined);
  }, []);

  const media = useMediaProctor({
    camera: !!quiz?.requireProctoring && !!quiz.proctorCamera,
    microphone: !!quiz?.requireProctoring && !!quiz.proctorMicrophone,
    active: !!attempt && !result,
    onEvent: report,
  });
  const stopMedia = media.stop;
  useEffect(() => {
    if (result) stopMedia();
  }, [result, stopMedia]);

  useEffect(() => {
    if (!attempt || !quiz?.requireProctoring || result) return;
    const onVisibility = () => document.hidden && report('TAB_SWITCH');
    const onFullscreen = () => !document.fullscreenElement && report('FULLSCREEN_EXIT');
    const onClipboard = () => report('COPY_PASTE');
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreen);
    document.addEventListener('copy', onClipboard);
    document.addEventListener('paste', onClipboard);
    document.addEventListener('cut', onClipboard);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('fullscreenchange', onFullscreen);
      document.removeEventListener('copy', onClipboard);
      document.removeEventListener('paste', onClipboard);
      document.removeEventListener('cut', onClipboard);
    };
  }, [attempt, quiz?.requireProctoring, result, report]);

  const start = () =>
    run(async () => {
      if (!quiz) return;
      if (quiz.requireProctoring) await document.documentElement.requestFullscreen?.().catch(() => undefined); // needs this click
      // The camera and microphone must be on before the clock starts.
      try {
        await media.start();
      } catch (e) {
        if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
        throw e;
      }
      const r = await api.post<{ data: Attempt }>(`/api/v1/quizzes/${quiz.id}/start`, {});
      clockOffset.current = new Date(r.data.serverTime).getTime() - Date.now();
      // A timed quiz only hands out its questions once the clock runs.
      const opened = await api.get<{ data: QuizView }>(`/api/v1/quizzes/${quiz.id}`);
      autoTries.current = { count: 0, at: 0 };
      attemptRef.current = r.data;
      setQuiz(opened.data);
      setValues(loadDraft(r.data.submissionId));
      setAttempt(r.data);
    });

  const close = () => {
    if (attempt && !result && !window.confirm(t('learn.quiz.leaveConfirm'))) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    onClose();
  };

  const questionCount = quiz?.questionCount ?? quiz?.questions.length ?? 0;
  const q = quiz?.questions[index];
  const missing = quiz ? unanswered(quiz.questions, values) : [];
  const set = (id: string, v: AnswerValue) => {
    clearError();
    setValues((p) => ({ ...p, [id]: v }));
  };

  return (
    <div
      className="pop-overlay fixed inset-0 z-50 bg-canvas/90 backdrop-blur-md flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('learn.quiz.dialog')}
    >
      <div className="bg-surface border border-line rounded-3xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="bg-canvas border-b border-line px-6 py-4 flex items-center justify-between gap-4">
          <div>
            <h3 className="font-bold text-base text-ink">{quiz?.title ?? t('learn.quiz.defaultTitle')}</h3>
            {quiz?.course && (
              <p className="text-xs text-ink-muted">
                {quiz.course.code} · {quiz.course.title}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {attempt && !result && left !== null && (
              <span
                className={`flex items-center gap-1.5 text-xs font-mono font-bold px-3 py-1 rounded-full border ${left <= 60 ? 'text-danger bg-danger/10 border-danger/30' : 'text-accent bg-accent/10 border-accent/30'}`}
                aria-live={left <= 60 ? 'polite' : 'off'}
              >
                <Clock className="h-3.5 w-3.5" />
                {formatClock(left)}
              </span>
            )}
            <button onClick={close} aria-label={t('common.close')} className="p-1 rounded-xl hover:bg-raised text-ink-muted hover:text-ink">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {loadError && <Banner kind="error">{loadError}</Banner>}
          {error && <Banner kind="error">{error}</Banner>}
          {!quiz && !loadError && <div className="text-xs text-ink-subtle">{t('common.loading')}</div>}

          {/* Intro */}
          {quiz && !attempt && !result && (
            <div className="space-y-4">
              <ul className="text-xs text-ink space-y-1.5 list-disc pl-5">
                <li>{t.plural('learn.quiz.questionsPass', questionCount, { percent: quiz.passingPercent })}</li>
                <li>{quiz.timeLimitMins ? t('learn.quiz.timeLimit', { minutes: quiz.timeLimitMins }) : t('learn.quiz.noTimeLimit')}</li>
                <li>{t.plural('learn.quiz.attempts', quiz.attemptsRemaining, { max: quiz.maxAttempts })}</li>
              </ul>
              {quiz.requireProctoring && (
                <div className="p-4 rounded-2xl border border-danger/30 bg-danger/10 text-xs text-danger space-y-1">
                  <div className="flex items-center gap-2 font-bold">
                    <ShieldAlert className="h-4 w-4" /> {t('learn.quiz.monitored')}
                  </div>
                  <p>{t('learn.quiz.monitoredBody')}</p>
                  {media.needed && (
                    <p>
                      {quiz.proctorCamera && quiz.proctorMicrophone
                        ? t('learn.quiz.mediaUses.both')
                        : quiz.proctorCamera
                          ? t('learn.quiz.mediaUses.camera')
                          : t('learn.quiz.mediaUses.microphone')}
                      {quiz.proctorCamera ? ` ${t('learn.quiz.mediaFace')}` : ''}
                      {quiz.proctorMicrophone ? ` ${t('learn.quiz.mediaSound')}` : ''} <RichText text={t('learn.quiz.mediaPrivacy')} />
                    </p>
                  )}
                </div>
              )}
              {quiz.attemptsRemaining === 0 && !quiz.hasOpenAttempt ? (
                <Banner kind="error">{t('learn.quiz.allAttemptsUsed')}</Banner>
              ) : (
                <button className={btn} disabled={busy || questionCount === 0} onClick={start}>
                  {busy ? t('learn.quiz.starting') : quiz.hasOpenAttempt ? t('learn.quiz.resume') : t('learn.quiz.start')}
                </button>
              )}
            </div>
          )}

          {/* Taking */}
          {quiz && attempt && !result && q && (
            <div className="space-y-4">
              {notice && (
                <div
                  role="status"
                  className="p-3 rounded-xl border border-accent/30 bg-accent/10 text-xs text-accent flex items-start gap-2"
                >
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  {notice.kind === 'auto'
                    ? t('learn.quiz.autoSubmitted')
                    : t('learn.quiz.eventNotice', { event: integrityLabel(t, notice.event) })}
                </div>
              )}
              {quiz.requireProctoring && !document.fullscreenElement && (
                <button className={ghost} onClick={() => document.documentElement.requestFullscreen?.().catch(() => undefined)}>
                  {t('learn.quiz.returnFullscreen')}
                </button>
              )}
              {media.needed && (
                <div className="flex items-center gap-3 p-2 rounded-2xl border border-line bg-canvas">
                  {quiz.proctorCamera && (
                    // Shown to the learner only (mirrored, like a mirror); it is never uploaded.
                    <video
                      ref={media.videoRef}
                      muted
                      playsInline
                      aria-label={t('learn.quiz.yourCamera')}
                      className="h-16 w-24 rounded-xl object-cover bg-black -scale-x-100"
                    />
                  )}
                  <div className="text-[11px] text-ink-muted space-y-0.5">
                    <div className="flex items-center gap-3 font-semibold text-ink">
                      {quiz.proctorCamera && (
                        <span className="flex items-center gap-1">
                          <Camera className="h-3.5 w-3.5" /> {t('learn.quiz.cameraOn')}
                        </span>
                      )}
                      {quiz.proctorMicrophone && (
                        <span className="flex items-center gap-1">
                          <Mic className="h-3.5 w-3.5" /> {t('learn.quiz.microphoneOn')}
                        </span>
                      )}
                    </div>
                    <div>{t('learn.quiz.deviceOnly')}</div>
                    {media.detectorProblem && <div className="text-accent">{media.detectorProblem}</div>}
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between text-[11px] text-ink-subtle">
                <span>{t('learn.quiz.questionOf', { n: index + 1, total: quiz.questions.length })}</span>
                <span>{t.plural('learn.quiz.points', q.points)}</span>
              </div>
              <p className="text-sm text-ink whitespace-pre-wrap">{q.questionText}</p>

              {['MULTIPLE_CHOICE', 'TRUE_FALSE'].includes(q.questionType) && (
                <fieldset className="space-y-2">
                  <legend className="sr-only">{t('learn.quiz.chooseOne')}</legend>
                  {choicesFor(q).map((c) => (
                    <label
                      key={c.id}
                      className={`flex items-center gap-3 p-3 rounded-xl border text-xs cursor-pointer ${values[q.id] === c.id ? 'border-brand-mark bg-brand/15 text-ink' : 'border-line bg-canvas text-ink hover:border-line'}`}
                    >
                      <input type="radio" name={q.id} checked={values[q.id] === c.id} onChange={() => set(q.id, c.id)} />
                      {c.text}
                    </label>
                  ))}
                </fieldset>
              )}
              {q.questionType === 'MULTI_SELECT' && (
                <fieldset className="space-y-2">
                  <legend className="text-[11px] text-ink-subtle mb-1">{t('learn.quiz.selectAll')}</legend>
                  {choicesFor(q).map((c) => {
                    const picked = (Array.isArray(values[q.id]) ? (values[q.id] as string[]) : []).includes(c.id);
                    return (
                      <label
                        key={c.id}
                        className={`flex items-center gap-3 p-3 rounded-xl border text-xs cursor-pointer ${picked ? 'border-brand-mark bg-brand/15 text-ink' : 'border-line bg-canvas text-ink hover:border-line'}`}
                      >
                        <input
                          type="checkbox"
                          checked={picked}
                          onChange={(e) => {
                            const cur = Array.isArray(values[q.id]) ? (values[q.id] as string[]) : [];
                            set(q.id, e.target.checked ? [...cur, c.id] : cur.filter((x) => x !== c.id));
                          }}
                        />
                        {c.text}
                      </label>
                    );
                  })}
                </fieldset>
              )}
              {['SHORT_ANSWER', 'FORMULA_CALCULATED'].includes(q.questionType) && (
                <input
                  className={field}
                  aria-label={t('learn.quiz.yourAnswer')}
                  value={(values[q.id] as string) ?? ''}
                  onChange={(e) => set(q.id, e.target.value)}
                  placeholder={q.questionType === 'FORMULA_CALCULATED' ? t('learn.quiz.enterNumber') : t('learn.quiz.yourAnswer')}
                />
              )}
              {['ESSAY', 'CODE_SANDBOX'].includes(q.questionType) && (
                <textarea
                  className={`${field} ${q.questionType === 'CODE_SANDBOX' ? 'font-mono' : ''}`}
                  rows={q.questionType === 'CODE_SANDBOX' ? 10 : 7}
                  aria-label={t('learn.quiz.yourAnswer')}
                  value={(values[q.id] as string) ?? ''}
                  onChange={(e) => set(q.id, e.target.value)}
                />
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                <div className="flex gap-2">
                  <button className={ghost} disabled={index === 0} onClick={() => setIndex((i) => i - 1)}>
                    {t('learn.quiz.previous')}
                  </button>
                  <button className={ghost} disabled={index === quiz.questions.length - 1} onClick={() => setIndex((i) => i + 1)}>
                    {t('learn.quiz.next')}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1" aria-label={t('learn.quiz.navigator')}>
                  {quiz.questions.map((x, i) => (
                    <button
                      key={x.id}
                      onClick={() => setIndex(i)}
                      aria-label={t(isAnswered(values[x.id]) ? 'learn.quiz.navQuestionAnswered' : 'learn.quiz.navQuestion', { n: i + 1 })}
                      className={`h-6 w-6 rounded-md text-[10px] font-bold border ${i === index ? 'border-brand-mark text-ink' : isAnswered(values[x.id]) ? 'bg-success/10 text-success border-success/30' : 'bg-canvas text-ink-subtle border-line'}`}
                    >
                      {i + 1}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t border-line pt-4 flex items-center justify-between gap-3">
                <span className="text-[11px] text-ink-subtle">
                  {missing.length === 0 ? t('learn.quiz.allAnswered') : t('learn.quiz.unanswered', { count: missing.length })}
                  {quiz.requireProctoring && events > 0 ? ` ${t.plural('learn.quiz.events', events)}` : ''}
                </span>
                <button
                  className={btn}
                  disabled={busy}
                  onClick={() => {
                    if (missing.length > 0 && !window.confirm(t('learn.quiz.submitConfirm', { count: missing.length }))) return;
                    submit();
                  }}
                >
                  {busy ? t('learn.quiz.submitting') : t('learn.quiz.submit')}
                </button>
              </div>
            </div>
          )}

          {/* Result */}
          {result && (
            <div className="space-y-4 text-center py-6">
              {notice?.kind === 'auto' && <Banner kind="ok">{t('learn.quiz.autoSubmitted')}</Banner>}
              <CheckCircle2
                className={`h-12 w-12 mx-auto ${result.pendingManualGrading ? 'text-accent' : result.passed ? 'text-success' : 'text-danger'}`}
              />
              <div className="text-3xl font-extrabold text-ink">{result.percentage}%</div>
              <p className="text-xs text-ink-muted">{t('learn.quiz.pointsScore', { score: result.score, max: result.maxScore })}</p>
              <p className="text-sm text-ink">
                {result.pendingManualGrading ? t('learn.quiz.pending') : result.passed ? t('learn.quiz.passed') : t('learn.quiz.failed')}
              </p>
              {result.attemptsRemaining > 0 && !result.passed && (
                <p className="text-[11px] text-ink-subtle">{t.plural('learn.quiz.attemptsLeft', result.attemptsRemaining)}</p>
              )}
              <div className="flex justify-center gap-2">
                <button
                  className="px-4 py-2 rounded-xl border border-line bg-surface hover:bg-raised text-xs font-semibold text-ink"
                  onClick={() => setShowReview((v) => !v)}
                  aria-expanded={showReview}
                >
                  {showReview ? t('learn.quiz.hideAnswers') : t('learn.quiz.reviewAnswers')}
                </button>
                <button className={btn} onClick={onClose}>
                  {t('learn.quiz.done')}
                </button>
              </div>
              {showReview && quiz && <AttemptReview quizId={quiz.id} submissionId={result.submissionId} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
