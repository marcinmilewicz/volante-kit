import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Queue } from '../../shared/types.ts';
import { removeQueue, setFlash } from '../live.ts';
import { useWritable } from './CloseTask.tsx';
import { plural } from '../format.ts';

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 6h18" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

/**
 * A small grey trash icon next to every queue. A click asks first; only the confirmation removes the queue directory -
 * a git commit, or the system trash for a queue outside git. A finished queue (every task done, gates green) needs one
 * click to confirm; any other also needs its name typed, after the warnings (open work, an agent on it, ...). A queue
 * the server cannot remove at all still shows the icon; the dialog says why.
 */
export function RemoveQueue({ queue, onRemoved }: { queue: Queue; onRemoved?: () => void }) {
  const writable = useWritable();
  const [open, setOpen] = useState(false);
  const finished = queue.removable.ok && queue.removable.finished === true;
  if (!writable) return null;
  return (
    <>
      <button
        type="button"
        className={finished ? 'trash-btn' : 'trash-btn unfinished'}
        title={
          !queue.removable.ok
            ? `The queue ${queue.name} cannot be removed here: ${queue.removable.reason}`
            : finished
              ? `Remove the finished queue ${queue.name} (${queue.removable.reason})`
              : `Remove the queue ${queue.name} although it is not finished (${queue.removable.reason})`
        }
        aria-label={`Remove the queue ${queue.name}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <TrashIcon />
      </button>
      {/* A portal: the icon may sit inside a link, and a click in the dialog must not follow it. */}
      {open && createPortal(<ConfirmRemove queue={queue} onClose={() => setOpen(false)} onRemoved={onRemoved} />, document.body)}
    </>
  );
}

/** The amber line of the confirmation: what open work goes with the queue (nothing, when only a warning stops it). */
function unfinishedText(queue: Queue): string {
  const c = queue.counts;
  if (!queue.error && c.total && c.done === c.total && queue.removable.reason === queue.removable.warnings?.[0]) return 'Every task is done, but:';
  const open = queue.error ? '' : openWork(queue);
  return `The queue is not finished: ${queue.removable.reason}${open ? ` (${open})` : ''}. Its open tasks, decisions and checks go with it - nothing runs them afterwards.`;
}

/** What is still open in an unfinished queue, for the confirmation. */
function openWork(queue: Queue): string {
  const c = queue.counts;
  const parts = [
    c.running && `${c.running} running`,
    c.ready + c.later && `${plural(c.ready + c.later, 'task')} to do`,
    c.waiting && `${c.waiting} waiting for you`,
    c.blocked + c.uncommitted && `${c.blocked + c.uncommitted} stuck`,
  ].filter(Boolean);
  return parts.join(', ');
}

function ConfirmRemove({ queue, onClose, onRemoved }: { queue: Queue; onClose: () => void; onRemoved?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  const finished = queue.removable.finished === true;
  const confirmed = queue.removable.ok && (finished || typed.trim() === queue.name);
  useEffect(() => {
    cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const confirm = async () => {
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const done = await removeQueue(queue.name, !finished);
      // The queue (and this dialog with it) disappears with the next snapshot: the outcome goes to the app.
      setFlash(
        done.commit
          ? {
              title: `Queue ${queue.name} removed`,
              text: `Commit ${done.commit}${done.trashed ? `, the directory with its uncommitted changes is in ${done.trashed}` : ''}. To bring the committed version back:`,
              command: `git checkout ${done.commit}^ -- ${queue.dir}`,
            }
          : { title: `Queue ${queue.name} moved to the trash`, text: done.trashed ?? '' },
      );
      onClose();
      onRemoved?.();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const viaGit = queue.removable.how !== 'trash';

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="remove-title">
        <h2 id="remove-title">{finished || !queue.removable.ok ? `Remove the queue ${queue.name}?` : `Remove the unfinished queue ${queue.name}?`}</h2>
        {!queue.removable.ok ? (
          <div className="att att-red small">The dashboard cannot remove it: {queue.removable.reason}.</div>
        ) : finished ? (
          <p>
            {queue.counts.total === 1 ? 'Its only task is done' : `All ${queue.counts.total} tasks are done`}{queue.verification?.status === 'green' ? <> and the gates are green at <code>{queue.verification.commit}</code></> : null}.
            This removes the whole directory <code>{queue.dir}/</code> - {plural(queue.specs.length, 'spec')} and <code>state.yaml</code>.
          </p>
        ) : (
          <>
            <div className="att att-amber small">
              {unfinishedText(queue)}
              {(queue.removable.warnings ?? []).length > 0 && (
                <ul className="plain">
                  {queue.removable.warnings!.map((w) => <li key={w}>⚠ {w}</li>)}
                </ul>
              )}
            </div>
            <p>
              This removes the whole directory <code>{queue.dir}/</code> - {plural(queue.specs.length, 'spec')} and <code>state.yaml</code>
              {queue.counts.done ? <>, and the record of {plural(queue.counts.done, 'done task')} (their commits stay in git)</> : null}.
            </p>
          </>
        )}
        <p className="muted small">
          {viaGit
            ? 'It is removed with git rm in one commit of that directory alone, so it can be restored from the history at any time. Other changes in the repo stay untouched.'
            : 'The queue is outside git: the directory goes to the system trash.'}
        </p>
        {queue.removable.ok && !finished && (
          <label className="confirm-name">
            <span className="small">
              Type <code>{queue.name}</code> to confirm
            </span>
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') confirm();
              }}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              aria-label={`Type ${queue.name} to confirm`}
            />
          </label>
        )}
        {error && <div className="att att-red small">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" ref={cancel} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn danger" onClick={confirm} disabled={busy || !confirmed}>
            {busy ? 'Removing…' : finished ? 'Remove the queue' : 'Remove the unfinished queue'}
          </button>
        </div>
      </div>
    </div>
  );
}
