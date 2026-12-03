import { useEffect } from 'react';
import type { LiveState } from '../live.ts';
import { dismissToast } from '../live.ts';
import { taskHref } from '../router.ts';
import { KindBadge } from './bits.tsx';

const LIFETIME_MS = 30_000;

function label(state: string): string {
  if (state === 'blocked') return 'The agent is blocked';
  if (state === 'uncommitted') return 'The commit was rejected';
  return 'Waits for you';
}

/** Tasks that just started to need you; a click opens the task. */
/** `multi`: the dashboard shows several projects - every toast names its project. */
export function Toasts({ toasts, multi = false }: { toasts: LiveState['toasts']; multi?: boolean }) {
  useEffect(() => {
    if (!toasts.length) return;
    const oldest = toasts[0]!;
    const t = setTimeout(() => dismissToast(oldest.id), LIFETIME_MS);
    return () => clearTimeout(t);
  }, [toasts]);
  if (!toasts.length) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.length > 1 && (
        <button type="button" className="link-btn small toast-clear" onClick={() => dismissToast('all')}>
          dismiss all
        </button>
      )}
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.state}`}>
          <a className="toast-body" href={taskHref(t.queue, t.task, t.project)} onClick={() => dismissToast(t.id)}>
            <div className="toast-head">
              {label(t.state)} · <span className="muted">{multi ? `${t.projectName} / ` : ''}{t.queue}</span>
            </div>
            <div>
              <code>{t.task}</code> <KindBadge kind={t.kind} /> {t.title}
            </div>
            {t.note && t.state === 'waiting' && <div className="muted small ellipsis">{t.note}</div>}
          </a>
          <button type="button" className="btn btn-icon toast-x" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
