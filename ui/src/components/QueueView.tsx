import { useMemo, useState } from 'react';
import type { LogEvent, Queue, Snapshot, Task, TaskState } from '../../shared/types.ts';
import { ago, duration } from '../format.ts';
import { projectApi, useFetch } from '../live.ts';
import { Markdown } from '../markdown.tsx';
import { href, taskHref, type Route } from '../router.ts';
import { TaskDrawer } from './TaskDrawer.tsx';
import { CloseTaskButton } from './CloseTask.tsx';
import { RemoveQueue } from './RemoveQueue.tsx';
import { TaskTime } from './TaskTime.tsx';
import { Empty, KindBadge, Progress, StateDot, VerificationBadge, VerifiedMark } from './bits.tsx';

const GROUPS: { state: TaskState; title: string; hint: string }[] = [
  { state: 'running', title: 'Running', hint: 'an agent works on it now' },
  { state: 'blocked', title: 'Blocked', hint: 'the agent stopped: needs a human' },
  { state: 'uncommitted', title: 'Uncommitted', hint: 'the commit was rejected: needs a human' },
  { state: 'ready', title: 'Ready', hint: 'the loop takes these, in order' },
  { state: 'waiting', title: 'Waiting for you', hint: 'decisions, actions, sessions and checks' },
  { state: 'later', title: 'Later', hint: 'a dependency is not done yet' },
  { state: 'done', title: 'Done', hint: 'newest last, as in state.yaml' },
];

type Filter = 'all' | 'open' | 'done';

function TaskRow({ queue, task, selected }: { queue: Queue; task: Task; selected: boolean }) {
  const isNext = task.id === queue.next || task.id === queue.nextFix;
  return (
    <a className={`task-row ${selected ? 'selected' : ''}`} href={taskHref(queue.name, selected ? null : task.id)}>
      <StateDot state={task.state} />
      <code className="task-id">{task.id}</code>
      <KindBadge kind={task.kind} />
      <span className="task-title">{task.title}</span>
      {isNext && <span className="badge badge-blue">next</span>}
      {task.blockedBy.length > 0 && task.state !== 'done' && <span className="muted small nowrap" title="waits for">⧗ {task.blockedBy.join(', ')}</span>}
      <span className="task-meta">
        {task.timing && <TaskTime timing={task.timing} />}
        <VerifiedMark task={task} />
        {task.commit && <code className="muted">{task.commit.slice(0, 7)}</code>}
        {task.date && <span className="muted small">{task.date}</span>}
        {task.state === 'waiting' && <CloseTaskButton small task={{ queue: queue.name, id: task.id, title: task.title, kind: task.kind, status: task.status }} />}
      </span>
    </a>
  );
}

function SpecsTab({ queue, spec }: { queue: Queue; spec: string | null }) {
  const file = spec ?? queue.specs[0] ?? null;
  const { data, error, loading } = useFetch<{ text: string }>(file ? projectApi(`spec?queue=${encodeURIComponent(queue.name)}&file=${encodeURIComponent(file)}`) : null, queue.updated);
  if (!queue.specs.length) return <Empty>This queue has no spec files.</Empty>;
  return (
    <div className="specs">
      <nav className="spec-tabs">
        {queue.specs.map((s) => (
          <a key={s} className={s === file ? 'chip active' : 'chip'} href={href({ view: 'queue', project: null, queue: queue.name, task: null, tab: 'specs', spec: s })}>
            {s}
          </a>
        ))}
      </nav>
      <article className="card spec-body">
        {loading && !data && <p className="muted">Loading…</p>}
        {error && <p className="red-text">{error}</p>}
        {data && <Markdown text={data.text} />}
      </article>
    </div>
  );
}

export function QueueView({ snap, route, log, now }: { snap: Snapshot; route: Extract<Route, { view: 'queue' }>; log: LogEvent[]; now: number }) {
  const queue = snap.queues.find((q) => q.name === route.queue);
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const tasks = useMemo(() => {
    if (!queue) return [];
    const needle = search.trim().toLowerCase();
    return queue.tasks.filter((t) => {
      if (filter === 'open' && t.state === 'done') return false;
      if (filter === 'done' && t.state !== 'done') return false;
      if (!needle) return true;
      return [t.id, t.title, t.note ?? '', t.scope ?? '', t.commit ?? ''].some((x) => x.toLowerCase().includes(needle));
    });
  }, [queue, filter, search]);

  if (!queue) return <div className="page"><Empty>No queue named {route.queue}. <a href="#/">Back to the overview</a></Empty></div>;
  const selected = route.task ? queue.tasks.find((t) => t.id === route.task) ?? null : null;
  const v = queue.verification;

  return (
    <div className={`page with-drawer ${selected ? 'drawer-open' : ''}`}>
      <div className="page-body">
        <header className="page-head">
          <div>
            <h1>{queue.name}</h1>
            <p className="muted">
              <code>{queue.dir}</code> · state.yaml changed {ago(queue.updated, now)}
            </p>
          </div>
          <span className="card-head-end">
            <VerificationBadge queue={queue} />
            <RemoveQueue queue={queue} onRemoved={() => (location.hash = '#/')} />
          </span>
        </header>
        <Progress queue={queue} height={10} />
        <div className="queue-facts">
          <span>{queue.counts.done}/{queue.counts.total} done</span>
          <span>next: {queue.nextFix ? <a href={taskHref(queue.name, queue.nextFix)}><code>{queue.nextFix}</code> (fix)</a> : queue.next ? <a href={taskHref(queue.name, queue.next)}><code>{queue.next}</code></a> : <span className="muted">none ready</span>}</span>
          {queue.time.tasks > 0 && (
            <span title={queue.time.estimated ? `${queue.time.estimated} of them estimated from commit times (no transcript left)` : 'from the agent sessions (Claude Code, opencode)'}>
              agent time: {duration(queue.time.seconds)} over {queue.time.tasks} tasks (avg {duration(queue.time.seconds / queue.time.tasks)})
              {queue.time.estimated > 0 && <span className="muted"> · {queue.time.estimated} ≈</span>}
            </span>
          )}
          <span>
            gates: {v ? <>{v.status} at <code>{v.commit?.slice(0, 9)}</code> on {v.date}</> : <span className="muted">never run</span>}
            {queue.pending.pending && <span className="muted"> · {queue.pending.reason}</span>}
          </span>
        </div>
        {(queue.error || queue.lint.errors.length > 0 || queue.lint.warnings.length > 0) && (
          <div className="lint">
            {queue.error && <div className="att att-red">{queue.error}</div>}
            {queue.lint.errors.filter((e) => e !== queue.error).map((e, i) => <div key={i} className="att att-red mono small">{e}</div>)}
            {queue.lint.warnings.map((w, i) => <div key={`w${i}`} className="att att-amber mono small">{w}</div>)}
          </div>
        )}
        <nav className="tabs">
          <a className={route.tab === 'tasks' ? 'tab active' : 'tab'} href={taskHref(queue.name)}>Tasks <span className="count">{queue.tasks.length}</span></a>
          <a className={route.tab === 'specs' ? 'tab active' : 'tab'} href={href({ view: 'queue', project: null, queue: queue.name, task: null, tab: 'specs', spec: null })}>Specs <span className="count">{queue.specs.length}</span></a>
        </nav>
        {route.tab === 'specs' ? (
          <SpecsTab queue={queue} spec={route.spec} />
        ) : (
          <>
            <div className="toolbar">
              <div className="segmented">
                {(['all', 'open', 'done'] as Filter[]).map((f) => (
                  <button key={f} type="button" className={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>{f}</button>
                ))}
              </div>
              <input className="search" placeholder="Filter by id, title, note, commit…" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            {GROUPS.map((g) => {
              const list = tasks.filter((t) => t.state === g.state);
              if (!list.length) return null;
              return (
                <section key={g.state} className="task-group">
                  <h3 className="group-head">
                    <StateDot state={g.state} /> {g.title} <span className="count">{list.length}</span> <span className="muted small">{g.hint}</span>
                  </h3>
                  <div className="task-list">
                    {list.map((t) => <TaskRow key={t.id} queue={queue} task={t} selected={t.id === selected?.id} />)}
                  </div>
                </section>
              );
            })}
            {!tasks.length && <Empty>No task matches.</Empty>}
          </>
        )}
      </div>
      {selected && <TaskDrawer key={`${queue.name}/${selected.id}`} snap={snap} queue={queue} task={selected} log={log} />}
    </div>
  );
}
