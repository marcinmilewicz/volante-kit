import type { AttentionEntry, LogEvent, ProjectSummary, WorkspaceInfo } from '../../shared/types.ts';
import { ago, offlineRemote, projectLabel } from '../format.ts';
import { projectHref, logHref } from '../router.ts';
import { LogRow } from './LiveLog.tsx';
import { attentionLink } from './Overview.tsx';
import { Empty, NowCard, ProjectChip, Section, TotalsBar, Icon } from './bits.tsx';

const LEVEL_ORDER = { red: 0, amber: 1, muted: 2 } as const;

/**
 * One project's attention, condensed for the view over all projects: every red entry, but "N tasks waiting" of each
 * queue and the unverified work of each queue become one line per project (a big repo has dozens of such queues).
 */
function condense(entries: AttentionEntry[]): AttentionEntry[] {
  const out: AttentionEntry[] = [];
  let waiting = 0;
  let waitingQueues = 0;
  let unverified = 0;
  for (const e of entries) {
    if (e.waiting) {
      waiting += Number(e.text.match(/: (\d+) tasks? waiting/)?.[1] ?? 1);
      waitingQueues += 1;
    } else if (e.level === 'muted' && e.queue && / not verified yet/.test(e.text)) unverified += 1;
    else out.push(e);
  }
  if (waiting) {
    const where = waitingQueues > 1 ? ` in ${waitingQueues} queues` : '';
    out.push({ level: 'amber', text: `${waiting} task${waiting === 1 ? '' : 's'} waiting for you${where}`, queue: null, task: null, waiting: true });
  }
  if (unverified) out.push({ level: 'muted', text: `${unverified} queue${unverified === 1 ? '' : 's'} with work not verified yet`, queue: null, task: null });
  return out;
}

/** The overview over every project: who works where, what needs a look, every project's progress. */
export function AllProjects({ workspace, summaries, log, now }: { workspace: WorkspaceInfo; summaries: Record<string, ProjectSummary>; log: LogEvent[]; now: number }) {
  const list = workspace.projects.map((p) => summaries[p.id]).filter((s): s is ProjectSummary => Boolean(s));
  const names = new Map(workspace.projects.map((p) => [p.id, projectLabel(p)]));
  const ref = (id: string) => ({ id, name: names.get(id) ?? id });
  const totals = list.reduce(
    (t, s) => ({ done: t.done + s.totals.done, ready: t.ready + s.totals.ready, waiting: t.waiting + s.totals.waiting + s.totals.stuck, open: t.open + s.totals.total - s.totals.done }),
    { done: 0, ready: 0, waiting: 0, open: 0 },
  );
  const active = list.flatMap((s) => s.sessions.filter((x) => x.active).map((session) => ({ s, session })));
  const attention = list
    .flatMap((s) => condense(s.attention).map((entry) => ({ s, entry })))
    .sort((a, b) => LEVEL_ORDER[a.entry.level] - LEVEL_ORDER[b.entry.level]);
  const recent = log.filter((e) => e.source !== 'agent' || e.level !== 'info' || !e.text.startsWith('»')).slice(-12).reverse();
  const loading = list.filter((s) => s.state === 'loading').length;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>All projects</h1>
          <p className="muted">
            {workspace.projects.length} projects{loading ? ` (${loading} still being read)` : ''} ·{' '}
            {active.length ? `${active.length} agent${active.length === 1 ? '' : 's'} working` : 'no agent working'}
            {workspace.config.path && <> · <span title="the repos and scans of this machine">{workspace.config.path}</span></>}
            {workspace.remotes.map((r) => (
              <span key={r.name} title={r.online ? r.url : `${r.url}${r.error ? ` - ${r.error}` : ''}`}>
                {' · '}
                <span className={`machine-tag${r.online ? '' : ' offline'}`}>{r.name}</span> {r.online ? 'online' : `offline${r.since ? ` since ${ago(r.since, now)}` : ''}`}
              </span>
            ))}
          </p>
        </div>
      </header>

      <div className="stats">
        <div className="stat stat-done"><span className="stat-i"><Icon name="check" /></span><span className="stat-n">{totals.done}</span><span className="stat-l">done</span></div>
        <div className="stat stat-ready"><span className="stat-i"><Icon name="list" /></span><span className="stat-n">{totals.ready}</span><span className="stat-l">ready for the agents</span></div>
        <div className="stat stat-waiting"><span className="stat-i"><Icon name="tray" /></span><span className="stat-n">{totals.waiting}</span><span className="stat-l">waiting for you</span></div>
        <div className="stat stat-open"><span className="stat-i"><Icon name="stack" /></span><span className="stat-n">{totals.open}</span><span className="stat-l">open in total</span></div>
      </div>

      <Section title="Now" count={active.length || undefined}>
        {active.length ? (
          <div className="now-list">
            {active.map(({ s, session }) => (
              <NowCard
                key={`${s.id}/${session.id}`}
                session={session}
                project={ref(s.id)}
                now={now}
                timing={s.running.find((r) => r.queue === session.queue && r.task.id === session.task)?.task.timing ?? null}
              />
            ))}
          </div>
        ) : (
          <Empty>No agent is working in any project right now.</Empty>
        )}
      </Section>

      <Section title="Projects" count={workspace.projects.length}>
        {workspace.projects.length ? (
          <div className="cards">
            {workspace.projects.map((p) => {
              const s = summaries[p.id];
              const working = s?.sessions.filter((x) => x.active).length ?? 0;
              const offline = offlineRemote(workspace, p);
              return (
                <a key={p.id} className={`card project-card${p.worktreeOf ? ' worktree' : ''}${offline ? ' offline' : ''}`} href={projectHref(p.id)}>
                  <div className="card-head">
                    <strong className="ellipsis">
                      <ProjectChip id={p.id} name={p.name} link={false} />
                      {p.machine && <span className={`machine-tag${offline ? ' offline' : ''}`}>{p.machine}</span>}
                    </strong>
                    <span className="card-head-end">
                      {working > 0 && <span className="badge badge-green"><span className="live-dot" /> {working} working</span>}
                      {(s?.totals.red ?? 0) > 0 && <span className="badge badge-red">{s!.totals.red} red</span>}
                    </span>
                  </div>
                  {offline && <div className="muted small">{p.machine} is offline{offline.since ? ` - last seen ${ago(offline.since, now)}` : ''}; this is what was last known</div>}
                  {!s || s.state === 'loading' ? (
                    <div className="muted small">{offline ? 'not read yet' : 'reading…'}</div>
                  ) : (
                    <>
                      <TotalsBar totals={s.totals} />
                      <div className="card-counts">
                        <span>{s.totals.done}/{s.totals.total} done</span>
                        <span>{s.totals.queues} {s.totals.queues === 1 ? 'queue' : 'queues'}</span>
                        {s.totals.ready > 0 && <span>{s.totals.ready} ready</span>}
                        {s.totals.waiting > 0 && <span className="amber-text">{s.totals.waiting} waiting for you</span>}
                        {s.totals.stuck > 0 && <span className="red-text">{s.totals.stuck} stopped</span>}
                      </div>
                      <div className="muted small ellipsis">
                        {s.branch ? <code>{s.branch}</code> : 'detached'}
                        {p.worktreeOf && ' · worktree'} · last change {ago(s.updated, now)}
                      </div>
                    </>
                  )}
                </a>
              );
            })}
          </div>
        ) : (
          <Empty>
            No project found. Name repos (<code>volante-kit-ui ~/dev/a ~/dev/b</code>), scan a directory (<code>--scan ~/dev</code>), or list them in{' '}
            <code>{workspace.config.path ?? '~/.config/volante-kit/ui.json'}</code>.
          </Empty>
        )}
      </Section>

      {(attention.length > 0 || workspace.config.errors.length > 0) && (
        <Section title="Needs attention" count={attention.length + workspace.config.errors.length}>
          <ul className="attention">
            {workspace.config.errors.map((e) => (
              <li key={e} className="att att-red">{e}</li>
            ))}
            {attention.map(({ s, entry }, i) => {
              const link = attentionLink(entry, s.id);
              return (
                <li key={i} className={`att att-${entry.level}`}>
                  <ProjectChip {...ref(s.id)} />
                  {link ? <a href={link}>{entry.text}</a> : <a href={projectHref(s.id)}>{entry.text}</a>}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <Section title="Recent events" actions={<a className="btn btn-small" href={logHref()}>Open live log</a>}>
        {recent.length ? (
          <div className="log compact">{recent.map((e) => <LogRow key={e.seq} event={e} project={e.project ? ref(e.project) : null} />)}</div>
        ) : (
          <Empty>Nothing yet.</Empty>
        )}
      </Section>
    </div>
  );
}
