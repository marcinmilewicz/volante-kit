import { useEffect, useMemo } from 'react';
import type { LogEvent } from '../shared/types.ts';
import { AllProjects } from './components/AllProjects.tsx';
import { Commits } from './components/Commits.tsx';
import { LiveLog } from './components/LiveLog.tsx';
import { Overview } from './components/Overview.tsx';
import { ProjectSwitcher } from './components/ProjectSwitcher.tsx';
import { QueueView } from './components/QueueView.tsx';
import { Runs } from './components/Runs.tsx';
import { RemoveQueue } from './components/RemoveQueue.tsx';
import { Toasts } from './components/Toasts.tsx';
import { Waiting } from './components/Waiting.tsx';
import { CopyButton, Empty, Icon, Progress } from './components/bits.tsx';
import { ago, offlineRemote } from './format.ts';
import { markLogSeen, setFlash, setFocus, useLive, useNow } from './live.ts';
import { href, logHref, projectHref, projectOf, setCurrentProject, taskHref, useRoute } from './router.ts';

const SELECTED_KEY = 'volante-kit:project';

function remembered(): string | null {
  try {
    return localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
}

function remember(id: string) {
  try {
    localStorage.setItem(SELECTED_KEY, id);
  } catch {}
}

export function App() {
  const live = useLive();
  const route = useRoute();
  const now = useNow();
  const ws = live.workspace;
  const projects = ws?.projects ?? [];
  const multi = projects.length > 1;
  const known = (id: string | null) => id !== null && (!ws || projects.some((p) => p.id === id));

  // The selected project: the one in the URL, else the last one chosen here, else where the dashboard was started.
  const routeProject = projectOf(route);
  const stored = remembered();
  const selected = known(routeProject) ? routeProject : known(stored) ? stored : (ws?.home ?? projects[0]?.id ?? null);
  setCurrentProject(selected);
  useEffect(() => {
    setFocus(selected);
    if (selected && ws) remember(selected);
  }, [selected, ws]);

  const snap = live.focus === selected ? live.snapshot : null;
  const summaries = Object.values(live.summaries);
  const active = summaries.reduce((n, s) => n + s.sessions.filter((x) => x.active).length, 0);
  const waiting = summaries.reduce((n, s) => n + s.totals.waiting + s.totals.stuck, 0);
  const unseen = live.log.filter((e) => e.seq > live.seenSeq).length;
  const unseenErrors = live.log.filter((e) => e.seq > live.seenSeq && e.level === 'error').length;
  const projectLog = useMemo(() => live.log.filter((e: LogEvent) => e.project === selected || e.project === null), [live.log, selected]);
  const current = projects.find((p) => p.id === selected) ?? null;

  useEffect(() => {
    if (route.view === 'log') markLogSeen();
  }, [route.view, live.log.length]);

  useEffect(() => {
    const name = multi ? 'volante-kit' : (current?.name ?? 'volante-kit');
    document.title = `${active ? '● ' : ''}${waiting ? `(${waiting}) ` : ''}${name}${multi ? '' : ' · volante-kit'}`;
  }, [multi, current?.name, active, waiting]);

  if (!ws) {
    return (
      <div className="boot">
        <div className="spinner" />
        <p>{live.connected ? 'Finding the projects…' : 'Connecting to the volante-kit ui server…'}</p>
      </div>
    );
  }

  const is = (view: string) => (route.view === view ? 'nav-item active' : 'nav-item');
  // With one project the views over all projects are that project's: the old single-repo dashboard.
  const overviewView = multi ? route.view === 'overview' : route.view === 'overview' || route.view === 'project';
  const projectMissing = routeProject !== null && !known(routeProject);

  const offline = offlineRemote(ws, current);
  const offlineNote = offline && (
    <div className="offline-note">
      <strong>{offline.name}</strong> is offline{offline.since ? ` (last seen ${ago(offline.since, now)})` : ''} - this is what was last known.
      {offline.error && <span className="muted"> {offline.error}</span>}
    </div>
  );

  const projectPage = () => {
    if (projectMissing) {
      return (
        <div className="page">
          <Empty>
            No project <code>{routeProject}</code> on this dashboard. <a href="#/">See all projects</a>.
          </Empty>
        </div>
      );
    }
    if (!snap && offline) {
      return (
        <div className="page">
          {offlineNote}
          <Empty>The queues of this project come from the dashboard on {offline.name}; they show up once it is back online.</Empty>
        </div>
      );
    }
    if (!snap) {
      return (
        <div className="boot">
          <div className="spinner" />
          <p>{live.summaries[selected ?? '']?.state === 'loading' ? `Reading ${current?.name ?? 'the project'}…` : 'Loading…'}</p>
        </div>
      );
    }
    const page = (() => {
    switch (route.view) {
      case 'queue':
        return <QueueView snap={snap} route={route} log={projectLog} now={now} />;
      case 'commits':
        return <Commits snap={snap} hash={route.hash} />;
      case 'runs':
        return <Runs snap={snap} dir={route.dir} file={route.file} now={now} />;
      default:
        return <Overview snap={snap} log={projectLog} now={now} title={multi ? (current?.name ?? 'Project') : 'Overview'} />;
    }
    })();
    return offlineNote ? <>{offlineNote}{page}</> : page;
  };

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="logo" aria-hidden="true">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.25" /><circle cx="12" cy="12" r="2.6" /><path d="M2.9 10.6 9.5 11.4M14.5 11.4l6.6-.8M12 14.6v6.6" /></svg>
          </span>
          <span className="grow">
            <strong className="ellipsis">{multi ? 'volante-kit' : (current?.name ?? 'volante-kit')}</strong>
            <small>{multi ? `${projects.length} projects · dashboard` : `volante-kit ${snap?.project.lockVersion ?? snap?.project.kitVersion ?? ''}`}</small>
          </span>
        </a>
        <nav>
          <a className={overviewView ? 'nav-item active' : 'nav-item'} href="#/">
            <Icon name="grid" />
            {multi ? 'All projects' : 'Overview'}
            {active > 0 && <span className="live-dot" title={`${active} agent${active === 1 ? '' : 's'} working`} />}
          </a>
          <a className={is('waiting')} href={href({ view: 'waiting' })}>
            <Icon name="tray" />
            Waiting for you {waiting > 0 && <span className="nav-badge amber">{waiting}</span>}
          </a>
          <a className={is('log')} href={logHref()}>
            <Icon name="wave" />
            Live log
            {route.view !== 'log' && unseen > 0 && <span className={`nav-badge ${unseenErrors ? 'red' : ''}`}>{unseen > 999 ? '999+' : unseen}</span>}
          </a>
          {!multi && (
            <>
              <a className={is('commits')} href={href({ view: 'commits', project: null, hash: null })}>
                <Icon name="commit" />
                Commits
              </a>
              <a className={is('runs')} href={href({ view: 'runs', project: null, dir: null, file: null })}>
                <Icon name="doc" />
                Run logs {snap && snap.runs.length > 0 && <span className="nav-badge muted">{snap.runs.length}</span>}
              </a>
            </>
          )}
        </nav>
        {multi && (
          <div className="project-section">
            <ProjectSwitcher projects={projects} summaries={live.summaries} selected={selected} remotes={ws.remotes} />
            <nav>
              <a className={route.view === 'project' ? 'nav-item active' : 'nav-item'} href={selected ? projectHref(selected) : '#/'}>
                <Icon name="folder" />
                Project overview
              </a>
              <a className={is('commits')} href={href({ view: 'commits', project: null, hash: null })}>
                <Icon name="commit" />
                Commits
              </a>
              <a className={is('runs')} href={href({ view: 'runs', project: null, dir: null, file: null })}>
                <Icon name="doc" />
                Run logs {snap && snap.runs.length > 0 && <span className="nav-badge muted">{snap.runs.length}</span>}
              </a>
            </nav>
          </div>
        )}
        <div className="nav-group">Queues{multi && current ? <span className="muted"> · {current.name}</span> : null}</div>
        <nav className="queues-nav">
          {snap?.queues.map((q) => (
            <a key={q.name} className={route.view === 'queue' && route.queue === q.name ? 'nav-queue active' : 'nav-queue'} href={taskHref(q.name)}>
              <span className="nav-queue-name">
                {q.name}
                {q.counts.running > 0 && <span className="live-dot" />}
                {q.error || q.lint.errors.length ? <span className="nav-badge red">!</span> : null}
                <RemoveQueue queue={q} onRemoved={() => (location.hash = selected ? projectHref(selected) : '#/')} />
              </span>
              <Progress queue={q} height={4} />
              <small>
                {q.counts.done}/{q.counts.total} done
                {q.counts.waiting ? ` · ${q.counts.waiting} waiting` : ''}
              </small>
            </a>
          ))}
          {snap && !snap.queues.length && <p className="muted small pad">No queues in {snap.project.queueRoot}/</p>}
          {!snap && selected && <p className="muted small pad">Loading…</p>}
        </nav>
        <footer className="sidebar-foot">
          <span className={live.connected ? 'conn ok' : 'conn off'}>{live.connected ? 'live' : 'reconnecting…'}</span>
          <span className="muted small" title={ws.notify ? `A desktop notification (${ws.notify}) comes when a task starts waiting for you` : 'Desktop notifications are off (--no-notify) or this machine has no notifier'}>
            {ws.notify ? '🔔 on' : '🔕 off'}
          </span>
          <span className="muted small">{snap ? `updated ${ago(snap.generated, now)}` : ''}</span>
        </footer>
      </aside>
      <main className="main">
        {route.view === 'overview' && multi && <AllProjects workspace={ws} summaries={live.summaries} log={live.log} now={now} />}
        {(route.view === 'project' || route.view === 'queue' || route.view === 'commits' || route.view === 'runs' || (route.view === 'overview' && !multi)) && projectPage()}
        {route.view === 'waiting' && <Waiting workspace={ws} waiting={live.waiting} />}
        {route.view === 'log' && <LiveLog workspace={ws} summaries={live.summaries} snap={snap} log={live.log} route={route} />}
      </main>
      <Toasts toasts={live.toasts} multi={multi} />
      {live.flash && (
        <div className="flash" role="status">
          <div className="grow">
            <strong>{live.flash.title}</strong>
            <div className="small">{live.flash.text}</div>
            {live.flash.command && (
              <div className="cmd">
                <code>{live.flash.command}</code>
                <CopyButton text={live.flash.command} />
              </div>
            )}
          </div>
          <button type="button" className="btn btn-icon" aria-label="Dismiss" onClick={() => setFlash(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}
