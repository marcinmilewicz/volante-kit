import { useState, type CSSProperties, type ReactNode } from 'react';
import type { AgentSession, ProjectSummary, Queue, Task, TaskKind, TaskState, TaskTiming } from '../../shared/types.ts';
import { KIND_HINT, KIND_LABEL, STATE_LABEL, ago } from '../format.ts';
import { projectHref, taskHref } from '../router.ts';
import { TaskTime } from './TaskTime.tsx';

const ICONS = {
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  tray: 'M4 13l2.5-7h11L20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM4 13h4.5l1.5 2.5h4l1.5-2.5H20',
  wave: 'M3 12h3l2-5 4 10 3-7 2 2h4',
  folder: 'M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z',
  commit: 'M8.5 12a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0M3 12h5.5M15.5 12H21',
  doc: 'M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v5h5M9 13h6M9 17h6',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  stack: 'M12 3 3 8l9 5 9-5zM3 13l9 5 9-5',
} as const;

/** A line icon in the style of the website's mark. */
export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function StateDot({ state }: { state: TaskState }) {
  return <span className={`dot dot-${state}`} title={STATE_LABEL[state]} aria-label={STATE_LABEL[state]} />;
}

export function StatePill({ state }: { state: TaskState }) {
  return (
    <span className={`pill pill-${state}`}>
      <StateDot state={state} />
      {STATE_LABEL[state]}
    </span>
  );
}

export function KindBadge({ kind, always = false }: { kind: TaskKind; always?: boolean }) {
  if (kind === 'task' && !always) return null;
  return (
    <span className={`kind kind-${kind}`} title={KIND_HINT[kind]}>
      {KIND_LABEL[kind]}
    </span>
  );
}

export function VerifiedMark({ task }: { task: Task }) {
  if (task.verified === null) return null;
  return task.verified ? (
    <span className="verified yes" title="covered by a green gate run">✓ verified</span>
  ) : (
    <span className="verified no" title="committed, but no green gate run covers it yet">○ unverified</span>
  );
}

export function VerificationBadge({ queue }: { queue: Queue }) {
  const v = queue.verification;
  if (v?.status === 'red') return <span className="badge badge-red" title={queue.pending.reason}>gates red · {v.failed.join(', ') || '?'}</span>;
  if (queue.pending.pending) return <span className="badge badge-amber" title={queue.pending.reason}>{queue.pending.tasks.length} unverified</span>;
  if (v?.status === 'green') return <span className="badge badge-green" title={queue.pending.reason}>gates green</span>;
  return <span className="badge badge-muted">no gate run</span>;
}

const ORDER: TaskState[] = ['done', 'running', 'ready', 'later', 'waiting', 'blocked', 'uncommitted'];

export function Progress({ queue, height = 8 }: { queue: Queue; height?: number }) {
  const total = queue.counts.total || 1;
  return (
    <div className="progress" style={{ height }} role="img" aria-label={`${queue.counts.done} of ${queue.counts.total} done`}>
      {ORDER.map((s) =>
        queue.counts[s] ? <span key={s} className={`seg seg-${s}`} style={{ width: `${(queue.counts[s] / total) * 100}%` }} title={`${STATE_LABEL[s]}: ${queue.counts[s]}`} /> : null,
      )}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Section({ title, count, children, actions }: { title: string; count?: number; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="section">
      <header className="section-head">
        <h2>
          {title}
          {count !== undefined && <span className="count">{count}</span>}
        </h2>
        {actions}
      </header>
      {children}
    </section>
  );
}

/** Shell-quotes one argument for a copyable command. */
export function shq(value: string): string {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A stable hue per project, so the same project has the same colour everywhere (chips in the log, cards). */
export function projectHue(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

/** The project of a row in a view over all projects: its name, in its colour; a link to it unless `link` is false. */
export function ProjectChip({ id, name, link = true }: { id: string; name: string; link?: boolean }) {
  const style = { '--hue': projectHue(id) } as CSSProperties;
  return link ? (
    <a className="project-chip" style={style} href={projectHref(id)} title={`Open ${name}`}>{name}</a>
  ) : (
    <span className="project-chip" style={style}>{name}</span>
  );
}

const TOTAL_ORDER = ['done', 'running', 'ready', 'later', 'waiting', 'stuck'] as const;
const TOTAL_LABEL: Record<(typeof TOTAL_ORDER)[number], string> = { done: 'done', running: 'running', ready: 'ready', later: 'later', waiting: 'waiting for you', stuck: 'stopped' };

/** Progress over all queues of a project. */
export function TotalsBar({ totals, height = 6 }: { totals: ProjectSummary['totals']; height?: number }) {
  const total = totals.total || 1;
  const later = Math.max(0, totals.total - totals.done - totals.running - totals.ready - totals.waiting - totals.stuck);
  const n = { ...totals, later };
  return (
    <div className="progress" style={{ height }} role="img" aria-label={`${totals.done} of ${totals.total} done`}>
      {TOTAL_ORDER.map((s) =>
        n[s] ? <span key={s} className={`seg seg-${s === 'stuck' ? 'blocked' : s}`} style={{ width: `${(n[s] / total) * 100}%` }} title={`${TOTAL_LABEL[s]}: ${n[s]}`} /> : null,
      )}
    </div>
  );
}

/** One working agent: what it works on and its last action. */
export function NowCard({ session, timing, project, now }: { session: AgentSession; timing: TaskTiming | null; project?: { id: string; name: string }; now: number }) {
  const s = session;
  return (
    <div className="now-card">
      <span className="live-dot big" />
      <div className="grow">
        <div className="now-title">
          {project && <ProjectChip id={project.id} name={project.name} />}
          {s.role === 'subagent' ? 'Subagent' : 'Session'}
          {s.task && (
            <>
              {' on '}
              {s.queue ? <a href={taskHref(s.queue, s.task, project?.id ?? null)}><code>{s.task}</code></a> : <code>{s.task}</code>}
            </>
          )}
          {s.queue && <span className="muted"> · {s.queue}</span>}
          {!s.task && (s.description || s.title) && <span className="muted"> · {s.description ?? s.title}</span>}
          {s.agent === 'opencode' && <span className="agent-tag">opencode{s.model ? ` · ${s.model}` : ''}</span>}
        </div>
        <div className="mono small ellipsis">{s.lastAction ?? '…'}</div>
      </div>
      {timing?.runningSince ? <TaskTime timing={timing} /> : <span className="muted small nowrap">{ago(s.updated, now)}</span>}
    </div>
  );
}
