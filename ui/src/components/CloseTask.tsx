import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TaskKind } from '../../shared/types.ts';
import { closeTask, getSession, setFlash } from '../live.ts';

/** Whether this dashboard may write (not --read-only); false until the session is known. */
export function useWritable(): boolean {
  const [writable, setWritable] = useState(false);
  useEffect(() => {
    let live = true;
    getSession().then((s) => live && setWritable(s.writable));
    return () => {
      live = false;
    };
  }, []);
  return writable;
}

const USER_KINDS: TaskKind[] = ['decision', 'action', 'session', 'check'];

interface Target {
  queue: string;
  id: string;
  title: string;
  kind: TaskKind;
  status: string;
  /** Another project than the one in focus (the Waiting page lists every project). */
  project?: string;
}

const PLACEHOLDER: Partial<Record<TaskKind, string>> = {
  decision: 'e.g. 30 days - simpler for users',
  check: 'optional: what you saw (empty = the note stays)',
};

/**
 * A "Done" button for a waiting user task. A click opens a small dialog: an optional outcome (required for a
 * decision) that replaces the note, then the server sets `status: done` and commits state.yaml.
 */
export function CloseTaskButton({ task, small }: { task: Target; small?: boolean }) {
  const writable = useWritable();
  const [open, setOpen] = useState(false);
  if (!writable || !USER_KINDS.includes(task.kind) || task.status === 'done') return null;
  return (
    <>
      <button
        type="button"
        className={`btn primary ${small ? 'btn-small' : ''}`}
        title={`Mark ${task.id} done`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
      >
        ✓ Done
      </button>
      {/* A portal: the button may sit inside a link (a card, a task row). */}
      {open && createPortal(<ConfirmClose task={task} onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function ConfirmClose({ task, onClose }: { task: Target; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const needsAnswer = task.kind === 'decision';
  const ready = !needsAnswer || outcome.trim() !== '';
  useEffect(() => {
    input.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const confirm = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const done = await closeTask(task.queue, task.id, outcome, task.project);
      setFlash({ title: `${task.id} done`, text: done.commit ? `state.yaml committed (${done.commit}).` : `state.yaml written, not committed: ${done.why}.` });
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="close-title">
        <h2 id="close-title">
          Mark <code>{task.id}</code> done?
        </h2>
        <p>{task.title}</p>
        <label className="confirm-name">
          <span className="small muted">{needsAnswer ? 'Your answer (goes into note)' : 'Outcome (optional, replaces the note)'}</span>
          <textarea
            ref={input}
            rows={3}
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) confirm();
            }}
            disabled={busy}
            placeholder={PLACEHOLDER[task.kind] ?? 'optional: what you did'}
          />
        </label>
        <p className="muted small">
          Sets <code>status: done</code> in state.yaml and commits that file alone (unless it already has uncommitted changes). If the answer creates new work, run{' '}
          <code>/spec-prep {task.queue}</code> afterwards.
        </p>
        {error && <div className="att att-red small">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn primary" onClick={confirm} disabled={busy || !ready}>
            {busy ? 'Saving…' : 'Mark done'}
          </button>
        </div>
      </div>
    </div>
  );
}
