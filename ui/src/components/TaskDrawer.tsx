import { useLayoutEffect, useRef, useState } from 'react';
import type { LogEvent, Queue, Snapshot, Task } from '../../shared/types.ts';
import { KIND_HINT, clock } from '../format.ts';
import { projectApi, useFetch } from '../live.ts';
import { Inline, Markdown, taskSection } from '../markdown.tsx';
import { href, taskHref } from '../router.ts';
import { CloseTaskButton } from './CloseTask.tsx';
import { CommitDetail } from './Commits.tsx';
import { RunList, TaskTime } from './TaskTime.tsx';
import { CopyButton, KindBadge, StatePill, VerifiedMark, shq } from './bits.tsx';

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function CloseCommand({ snap, queue, task }: { snap: Snapshot; queue: Queue; task: Task }) {
  const [outcome, setOutcome] = useState('');
  // Everything from state.yaml or the config is quoted: the command is pasted into a shell.
  if (!/^T\d+-[A-Za-z0-9]+$/.test(task.id)) return <p className="red-text small">The id {JSON.stringify(task.id)} is not valid (see the lint errors) - fix state.yaml first.</p>;
  const command = `node ${shq(`${snap.project.skillsPath}/spec-prep/queue.mjs`)} set ${shq(queue.dir)} ${shq(task.id)} status=done date=${today()}${outcome.trim() ? ` ${shq(`note=${outcome.trim()}`)}` : ''}`;
  return (
    <div className="close-box">
      <label className="small muted" htmlFor={`outcome-${task.id}`}>Your answer (goes into note)</label>
      <textarea id={`outcome-${task.id}`} rows={3} value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder={task.kind === 'decision' ? 'e.g. 30 days - simpler for users' : 'what you did or saw'} />
      <div className="cmd">
        <code>{command}</code>
        <CopyButton text={command} />
      </div>
      <p className="muted small">
        Run it in the repo (or edit state.yaml by hand). If the answer creates work, run <code>/spec-prep {queue.name}</code> instead.
      </p>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <div className="field-label">{label}</div>
      <div className="field-value">{children}</div>
    </div>
  );
}

function DepLinks({ queue, ids, all }: { queue: Queue; ids: string[]; all: Snapshot }) {
  if (!ids.length) return <span className="muted">none</span>;
  return (
    <span className="dep-links">
      {ids.map((id) => {
        const [q, t] = id.includes('/') ? id.split('/') : [queue.name, id];
        const target = all.queues.find((x) => x.name === q)?.tasks.find((x) => x.id === t);
        return (
          <a key={id} href={taskHref(q ?? queue.name, t ?? id)} className={`dep ${target?.status === 'done' ? 'dep-done' : 'dep-open'}`} title={target?.title}>
            {id}
          </a>
        );
      })}
    </span>
  );
}

/** One step of a task's activity: who, when, what, and the output when there is one. */
function ActivityStep({ event }: { event: LogEvent }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tl-ev src-${event.source} lvl-${event.level}`}>
      <div className="tl-h">
        <b>{event.source}</b>
        <span title={event.time}>{clock(event.time)}</span>
        {event.scope && <span className="ellipsis">{event.scope}</span>}
      </div>
      <div className="tl-t">{event.text}</div>
      {event.detail && (
        <>
          <button type="button" className="link-btn small" onClick={() => setOpen((x) => !x)}>
            {open ? 'Hide output' : 'Show output'}
          </button>
          {open && <pre className="log-detail">{event.detail}</pre>}
        </>
      )}
    </div>
  );
}

export function TaskDrawer({ snap, queue, task, log, closeHref, startTab = 'details' }: { snap: Snapshot; queue: Queue; task: Task; log: LogEvent[]; closeHref?: string; startTab?: 'details' | 'activity' }) {
  const [showCommit, setShowCommit] = useState(false);
  const [tab, setTab] = useState(startTab);
  const box = useRef<HTMLElement>(null);
  const spec = useFetch<{ text: string }>(task.spec && !task.scope ? projectApi(`spec?queue=${encodeURIComponent(queue.name)}&file=${encodeURIComponent(task.spec)}`) : null, queue.updated);
  const section = spec.data ? taskSection(spec.data.text, task.id) : null;
  // Oldest first, like a conversation: the newest step is at the bottom, where the drawer follows it.
  const activity = log.filter((e) => e.task === task.id && (!e.scope || e.scope === queue.name || e.source === 'agent' || e.source === 'git')).slice(-150);
  const isUser = !['task', 'fix'].includes(task.kind);
  const session = snap.sessions.find((s) => s.active && s.task === task.id);
  const last = activity.at(-1)?.seq;
  useLayoutEffect(() => {
    if (tab === 'activity' && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [tab, last]);

  return (
    <aside className="drawer" aria-label={`Task ${task.id}`} ref={box}>
      <header className="drawer-head">
        <div>
          <div className="drawer-id">
            <code>{task.id}</code> <KindBadge kind={task.kind} always /> <StatePill state={task.state} />
          </div>
          <h2>{task.title}</h2>
        </div>
        <a className="btn btn-icon" href={closeHref ?? taskHref(queue.name)} aria-label="Close">×</a>
      </header>
      <div className="drawer-tabs">
        <div className="segmented" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'details'} className={tab === 'details' ? 'active' : ''} onClick={() => setTab('details')}>Details</button>
          <button type="button" role="tab" aria-selected={tab === 'activity'} className={tab === 'activity' ? 'active' : ''} onClick={() => setTab('activity')}>
            Activity{activity.length ? ` · ${activity.length}` : ''}
          </button>
        </div>
      </div>
      {tab === 'activity' ? (
        <div className="drawer-body">
          {activity.length ? (
            <div className="timeline">{activity.map((e) => <ActivityStep key={e.seq} event={e} />)}</div>
          ) : (
            <p className="muted small">Nothing logged for {task.id} since the dashboard started.</p>
          )}
          {session && <div className="tl-live"><span className="live-dot" />An agent is working on it - new steps appear here</div>}
        </div>
      ) : (
      <div className="drawer-body">
        {session && (
          <div className="now-card">
            <span className="live-dot big" />
            <div className="grow">
              <div>An agent is working on it</div>
              <div className="mono small ellipsis">{session.lastAction}</div>
            </div>
          </div>
        )}
        <p className="muted small">{KIND_HINT[task.kind]}</p>
        <Field label="Status">
          <code>{task.status}</code>
          {task.date && <span className="muted"> · {task.date}</span>} <VerifiedMark task={task} />
        </Field>
        <Field label="Time">
          {task.timing ? (
            <>
              <TaskTime timing={task.timing} precise />
              <span className="muted small">
                {task.timing.source === 'commits' ? ' estimated from commit times' : task.timing.runs.length > 1 ? ` over ${task.timing.runs.length} runs` : ''}
              </span>
              <RunList timing={task.timing} />
            </>
          ) : (
            <span className="muted">{['task', 'fix'].includes(task.kind) ? (task.status === 'done' ? 'unknown (no transcript, no task commit)' : 'not started') : 'user task - not measured'}</span>
          )}
        </Field>
        <Field label="Depends on"><DepLinks queue={queue} ids={task.depends_on} all={snap} /></Field>
        {task.unblocks.length > 0 && <Field label="Unblocks"><DepLinks queue={queue} ids={task.unblocks} all={snap} /></Field>}
        {task.spec && (
          <Field label="Spec">
            <a href={href({ view: 'queue', project: null, queue: queue.name, task: null, tab: 'specs', spec: task.spec })}>{task.spec}</a>
          </Field>
        )}
        {task.gates.length > 0 && <Field label="Gates to turn green"><code>{task.gates.join(', ')}</code></Field>}
        {task.commit && (
          <Field label="Commit">
            <button type="button" className="link-btn" onClick={() => setShowCommit((x) => !x)}>
              <code>{task.commit}</code> {showCommit ? '▾' : '▸'}
            </button>
          </Field>
        )}
        {showCommit && task.commit && <CommitDetail hash={task.commit} compact />}
        {task.note && (
          <div className="block">
            <div className="field-label">{isUser && task.status !== 'done' ? 'Question / what to do' : 'Note'}</div>
            <div className="note"><Markdown text={task.note} /></div>
          </div>
        )}
        {task.done_when.length > 0 && (
          <div className="block">
            <div className="field-label">{task.kind === 'check' ? 'What to check' : 'Done when'}</div>
            <ul className="checklist">
              {task.done_when.map((d, i) => (
                <li key={i} className={task.status === 'done' ? 'checked' : ''}>
                  <Inline text={d} />
                </li>
              ))}
            </ul>
          </div>
        )}
        {task.read.length > 0 && (
          <div className="block">
            <div className="field-label">Read</div>
            <ul className="plain mono small">{task.read.map((r) => <li key={r}>{r}</li>)}</ul>
          </div>
        )}
        {task.scope && (
          <div className="block">
            <div className="field-label">Scope (inline definition)</div>
            <Markdown text={task.scope} />
          </div>
        )}
        {!task.scope && task.spec && (
          <div className="block">
            <div className="field-label">Definition in {task.spec}</div>
            {spec.loading && <p className="muted">Loading…</p>}
            {spec.error && <p className="red-text">{spec.error}</p>}
            {spec.data && (section ? <Markdown text={section} /> : <p className="muted">No <code>### {task.id}</code> section in the spec.</p>)}
          </div>
        )}
        {isUser && task.status !== 'done' && (
          <div className="block">
            <div className="field-label">Close it</div>
            <div className="close-actions">
              <CloseTaskButton task={{ queue: queue.name, id: task.id, title: task.title, kind: task.kind, status: task.status }} />
            </div>
            <details className="close-shell">
              <summary className="small muted">or from a shell</summary>
              <CloseCommand snap={snap} queue={queue} task={task} />
            </details>
          </div>
        )}
        {activity.length > 0 && (
          <Field label="Last step">
            <span className="mono small">{activity.at(-1)!.text.split('\n')[0]}</span>{' '}
            <button type="button" className="link-btn small" onClick={() => setTab('activity')}>all {activity.length} →</button>
          </Field>
        )}
      </div>
      )}
    </aside>
  );
}
