import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LogEvent, LogSource, ProjectSummary, Snapshot, WorkspaceInfo } from '../../shared/types.ts';
import { clock, day, projectLabel } from '../format.ts';
import { logHref, taskHref, type Route } from '../router.ts';
import { Empty, ProjectChip } from './bits.tsx';
import { TaskDrawer } from './TaskDrawer.tsx';

const SOURCES: { id: LogSource; label: string }[] = [
  { id: 'agent', label: 'agents' },
  { id: 'queue', label: 'queue' },
  { id: 'gates', label: 'gates' },
  { id: 'git', label: 'git' },
  { id: 'system', label: 'system' },
];
const RENDER_LIMIT = 1500;

/**
 * One event. `project`: shown as a chip (the log over several projects). A task links to its queue when the scope is
 * a queue: a queue event always is; for the others `queues` of the project says.
 */
export function LogRow({ event, queues, project, link, selected }: { event: LogEvent; queues?: string[]; project?: { id: string; name: string } | null; link?: string | null; selected?: boolean }) {
  const [open, setOpen] = useState(false);
  const today = new Date().toDateString() === new Date(event.time).toDateString();
  const queue = event.scope && (event.source === 'queue' || queues?.includes(event.scope)) ? event.scope : null;
  return (
    <div className={`log-row lvl-${event.level} src-${event.source}${selected ? ' selected' : ''}`}>
      <span className="log-time" title={event.time}>{today ? '' : `${day(event.time)} `}{clock(event.time)}</span>
      <span className={`log-src src-badge-${event.source}`}>{event.source}</span>
      {project && <ProjectChip id={project.id} name={project.name} />}
      {event.scope && <span className="log-scope" title={event.scope}>{event.scope}</span>}
      {event.task && (link ? <a className="log-task" href={link} title="Open the task beside the log">{event.task}</a> : queue ? <a className="log-task" href={taskHref(queue, event.task, event.project)}>{event.task}</a> : <span className="log-task">{event.task}</span>)}
      <span className="log-text">
        {event.text}
        {event.detail && (
          <button type="button" className="link-btn small" onClick={() => setOpen((x) => !x)}>
            {open ? ' less' : ' more'}
          </button>
        )}
        {open && event.detail && <pre className="log-detail">{event.detail}</pre>}
      </span>
    </div>
  );
}

/**
 * The log of every project. With more than one project each row names its project and a filter picks one; the queue
 * filter is there for the selected project (`snap`), whose queues the client knows.
 */
export function LiveLog({ workspace, summaries, snap, log, route }: { workspace: WorkspaceInfo | null; summaries: Record<string, ProjectSummary>; snap: Snapshot | null; log: LogEvent[]; route: Extract<Route, { view: 'log' }> }) {
  const [sources, setSources] = useState<Set<LogSource>>(() => new Set(SOURCES.map((s) => s.id)));
  const [problems, setProblems] = useState(false);
  const [project, setProject] = useState('');
  const [queue, setQueue] = useState('');
  const [search, setSearch] = useState('');
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const projects = workspace?.projects ?? [];
  const multi = projects.length > 1;
  const names = useMemo(() => new Map(projects.map((p) => [p.id, projectLabel(p)])), [projects]);
  const focus = projects.find((p) => p.root === snap?.project.root)?.id ?? null;
  // The queue filter needs the queues: those of the project in focus, when the log shows only it.
  const queueScope = !multi || (project !== '' && project === focus) ? snap : null;
  const queues = queueScope?.queues.map((q) => q.name) ?? [];
  const activeQueue = queueScope ? queue : '';
  const focusQueues = useMemo(() => snap?.queues.map((q) => q.name), [snap]);

  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const taskIds = activeQueue ? new Set(queueScope?.queues.find((q) => q.name === activeQueue)?.tasks.map((t) => t.id)) : null;
    return log
      .filter((e) => (paused === null || e.seq <= paused) && sources.has(e.source))
      .filter((e) => !project || e.project === project)
      .filter((e) => !problems || e.level === 'error' || e.level === 'warn')
      .filter((e) => !activeQueue || e.scope === activeQueue || (e.task !== null && taskIds?.has(e.task) && e.source === 'agent'))
      .filter((e) => !needle || `${e.text} ${e.scope ?? ''} ${e.task ?? ''} ${e.project ? names.get(e.project) : ''}`.toLowerCase().includes(needle))
      .slice(-RENDER_LIMIT);
  }, [log, sources, problems, project, activeQueue, search, paused, queueScope, names]);

  useLayoutEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onScroll = () => {
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      setFollow(atBottom);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const active = Object.values(summaries).flatMap((s) => s.sessions.filter((x) => x.active));
  // The task picked in the log, from the snapshot of its project (the route makes that project the focus).
  const picked = (() => {
    if (!route.task || !snap || route.project !== focus) return null;
    const has = (q: Snapshot['queues'][number]) => q.tasks.some((t) => t.id === route.task);
    const queue = snap.queues.find((q) => q.name === route.queue && has(q)) ?? snap.queues.find(has);
    const task = queue?.tasks.find((t) => t.id === route.task);
    return queue && task ? { queue, task } : null;
  })();
  const pickedLog = useMemo(() => (route.project ? log.filter((e) => e.project === route.project || e.project === null) : log), [log, route.project]);
  const linkOf = (e: LogEvent) => {
    const projectId = e.project ?? focus;
    if (!e.task || !projectId) return null;
    const queue = e.scope && (e.source === 'queue' || (e.project === focus && focusQueues?.includes(e.scope))) ? e.scope : null;
    return logHref(projectId, e.task, queue);
  };
  const toggle = (id: LogSource) =>
    setSources((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className={`page log-page with-drawer${picked ? ' drawer-open' : ''}`}>
      <div className="page-body">
      <header className="page-head">
        <div>
          <h1>Live log</h1>
          <p className="muted">
            Agent sessions and subagents (Claude Code transcripts and opencode sessions), queue changes, commits, gate runs and the headless loop.
            {active.length ? ` ${active.length} active now.` : ' Nothing is running right now.'}
          </p>
        </div>
      </header>
      <div className="toolbar">
        <div className="chips">
          {SOURCES.map((s) => (
            <button key={s.id} type="button" className={sources.has(s.id) ? `chip active src-chip-${s.id}` : 'chip'} onClick={() => toggle(s.id)}>
              {s.label}
            </button>
          ))}
          <button type="button" className={problems ? 'chip active src-chip-error' : 'chip'} onClick={() => setProblems((x) => !x)}>
            problems only
          </button>
        </div>
        {multi && (
          <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
            <option value="">all projects</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{projectLabel(p)}</option>)}
          </select>
        )}
        {queueScope && (
          <select value={activeQueue} onChange={(e) => setQueue(e.target.value)} aria-label="Queue">
            <option value="">all queues</option>
            {queues.map((q) => <option key={q} value={q}>{q}</option>)}
          </select>
        )}
        <input className="search" placeholder="Search…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="button" className="btn btn-small" onClick={() => setPaused((p) => (p === null ? (log.at(-1)?.seq ?? 0) : null))}>
          {paused === null ? 'Pause' : `Resume (${log.filter((e) => e.seq > paused).length} new)`}
        </button>
        {!follow && (
          <button type="button" className="btn btn-small primary" onClick={() => setFollow(true)}>
            ↓ Follow
          </button>
        )}
      </div>
      <div className="log full" ref={box}>
        {shown.length ? (
          shown.map((e) => (
            <LogRow
              key={e.seq}
              event={e}
              queues={e.project === focus ? focusQueues : undefined}
              project={multi && e.project ? { id: e.project, name: names.get(e.project) ?? e.project } : null}
              link={linkOf(e)}
              selected={!!picked && e.task === picked.task.id && (e.project ?? focus) === route.project}
            />
          ))
        ) : (
          <Empty>No events match.</Empty>
        )}
      </div>
      </div>
      {picked && snap && (
        <TaskDrawer key={`${route.project}/${picked.queue.name}/${picked.task.id}`} snap={snap} queue={picked.queue} task={picked.task} log={pickedLog} closeHref={logHref()} startTab="activity" />
      )}
    </div>
  );
}
