import { useEffect, useRef, useState } from 'react';
import { Check, Loader2, X, RotateCcw, WifiOff } from 'lucide-react';
import { api } from '../services/api';

/**
 * Live progress of one Sales run, on the Sales Manager page. Reads the run's
 * plain-language steps from GET /api/sales/runs/:id/events (built from the same
 * events the Console shows) every 2 seconds - only while the run is running and
 * this tab is visible. Errors retry with a growing wait and a calm note.
 */
const POLL_MS = 2000;
const MAX_BACKOFF_MS = 30000;
const LONG_WAIT_S = 20;

function formatElapsed(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  return m ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

function countText(step) {
  if (!step.count) return null;
  switch (step.key) {
    case 'search': return step.total ? `${step.count} of ${step.total}` : `${step.count}`;
    case 'contacts': return `${step.count} business${step.count === 1 ? '' : 'es'} checked`;
    case 'websites': return `${step.count} checked`;
    case 'drafts': return `${step.count} drafted - waiting for your approval`;
    default: return null;
  }
}

export default function SalesRunProgress({ runId, onFinished, onRetry, onDismiss }) {
  const [view, setView] = useState(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [gone, setGone] = useState(false);
  const [now, setNow] = useState(Date.now());
  const listRef = useRef(null);
  const finishedRef = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  // Poll while running and visible; stop when done/failed, on unmount, or while hidden.
  useEffect(() => {
    let stopped = false;
    let timer = null;
    let failures = 0;
    finishedRef.current = false;
    setView(null);
    setGone(false);
    setReconnecting(false);

    const schedule = (ms) => {
      clearTimeout(timer);
      if (!stopped && !finishedRef.current && !document.hidden) timer = setTimeout(tick, ms);
    };

    async function tick() {
      if (stopped || finishedRef.current || document.hidden) return;
      try {
        const data = await api.getSalesRunEvents(runId);
        if (stopped) return;
        failures = 0;
        setReconnecting(false);
        setView(data);
        if (data.status !== 'running') {
          finishedRef.current = true;
          onFinishedRef.current?.(data);
          return;
        }
        schedule(POLL_MS);
      } catch (err) {
        if (stopped) return;
        if (err?.status === 404) {
          finishedRef.current = true;
          setGone(true);
          return;
        }
        failures += 1;
        setReconnecting(true);
        schedule(Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS));
      }
    }

    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else if (!finishedRef.current) tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [runId]);

  const running = view?.status === 'running';

  // Elapsed time, ticking only while running.
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  // Keep the newest step in view.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view?.steps?.length]);

  const steps = view?.steps || [];
  const current = [...steps].reverse().find((s) => !s.done) || steps[steps.length - 1] || null;
  const started = view?.startedAt ? new Date(view.startedAt).getTime() : null;
  const ended = view?.finishedAt ? new Date(view.finishedAt).getTime() : null;
  const elapsed = started ? ((ended || now) - started) / 1000 : 0;
  const percent = view?.progress?.total ? Math.round((view.progress.done / view.progress.total) * 100) : null;
  const failed = view?.status === 'failed';
  const done = view?.status === 'done';

  return (
    <section aria-label="Sales run progress" className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3 min-w-0">
      <div className="flex items-center justify-between gap-3 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          {running || !view ? (
            <Loader2 size={15} className="animate-spin text-[var(--color-accent)] shrink-0" />
          ) : done ? (
            <Check size={15} className="text-[var(--color-success)] shrink-0" />
          ) : (
            <X size={15} className="text-[var(--color-danger)] shrink-0" />
          )}
          <h2 className="text-sm font-medium truncate">
            {gone ? 'Run progress' : !view ? 'Starting…' : running ? 'Working on it…' : done ? 'Finished' : "Couldn't finish"}
          </h2>
        </div>
        {view && <span className="text-xs text-[var(--color-text-muted)] shrink-0 tabular-nums">{formatElapsed(elapsed)}</span>}
      </div>

      {/* Overall bar: real percentage only when the number of steps is known. */}
      {(running || !view) && (
        <div className="h-1.5 w-full rounded-full bg-[var(--color-surface-2)] overflow-hidden" aria-hidden="true">
          {percent !== null ? (
            <div className="h-full rounded-full bg-[var(--color-accent)] transition-all duration-500" style={{ width: `${Math.max(4, percent)}%` }} />
          ) : (
            <div className="h-full w-full rounded-full bg-[var(--color-accent)]/60 animate-pulse" />
          )}
        </div>
      )}

      {/* The current step, announced politely to screen readers. */}
      <p role="status" aria-live="polite" className="sr-only">
        {current ? `${current.label}${countText(current) ? `, ${countText(current)}` : ''}` : ''}
      </p>

      {steps.length > 0 && (
        <ol ref={listRef} className="max-h-60 overflow-y-auto space-y-1.5 pr-1">
          {steps.map((s, i) => {
            const isCurrent = !s.done && running && i === steps.length - 1;
            const extra = countText(s);
            return (
              <li key={`${s.key}-${i}`} className="flex items-start gap-2 text-sm min-w-0">
                <span className="mt-0.5 shrink-0">
                  {s.done ? (
                    <Check size={14} className="text-[var(--color-success)]" />
                  ) : isCurrent ? (
                    <Loader2 size={14} className="animate-spin text-[var(--color-accent)]" />
                  ) : (
                    <X size={14} className="text-[var(--color-danger)]" />
                  )}
                </span>
                <span className={`min-w-0 break-words ${isCurrent ? 'text-[var(--color-text)]' : 'text-[var(--color-text-muted)]'}`}>
                  {s.label}
                  {extra && <span className="text-xs text-[var(--color-text-muted)]"> ({extra})</span>}
                </span>
              </li>
            );
          })}
        </ol>
      )}

      {running && elapsed > LONG_WAIT_S && (
        <p className="text-xs text-[var(--color-text-muted)]">This can take a few minutes. You can leave this page and come back.</p>
      )}

      {reconnecting && (
        <p className="flex items-center gap-1.5 text-xs text-[var(--color-text-muted)]">
          <WifiOff size={12} className="shrink-0" /> Reconnecting…
        </p>
      )}

      {gone && (
        <p className="text-xs text-[var(--color-text-muted)]">This run's live progress is no longer available. Its results, if any, are in the task list below.</p>
      )}

      {failed && view?.message && (
        <p className="text-sm text-[var(--color-text)] break-words">{view.message}</p>
      )}

      {(failed || done || gone) && (
        <div className="flex flex-wrap gap-2">
          {failed && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="flex items-center justify-center gap-1.5 min-h-[44px] px-4 rounded-md bg-[var(--color-accent)] text-black text-sm font-medium hover:brightness-110"
            >
              <RotateCcw size={14} /> Try again
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            className="flex items-center justify-center min-h-[44px] px-4 rounded-md border border-[var(--color-border)] text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
          >
            {done ? 'Close' : 'Dismiss'}
          </button>
        </div>
      )}
    </section>
  );
}
