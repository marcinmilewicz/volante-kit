import { attentionOf } from '../../shared/summary.ts';
import type { AttentionEntry, LogEvent, Snapshot } from '../../shared/types.ts';
import { ago, duration } from '../format.ts';
import { href, taskHref, logHref } from '../router.ts';
import { LogRow } from './LiveLog.tsx';
import { Empty, NowCard, Progress, Section, VerificationBadge, Icon } from './bits.tsx';
import { RemoveQueue } from './RemoveQueue.tsx';

/** Where an attention entry leads: its task, its queue, the waiting list, or nowhere. */
export function attentionLink(entry: AttentionEntry, project: string | null = null): string | undefined {
  if (entry.waiting) return href({ view: 'waiting' });
  if (entry.queue) return taskHref(entry.queue, entry.task, project);
  return undefined;
}

/** The page of one project: what runs, what needs a look, its queues. */
export function Overview({ snap, log, now, title = 'Overview' }: { snap: Snapshot; log: LogEvent[]; now: number; title?: string }) {
  const active = snap.sessions.filter((s) => s.active);
  const lastSession = snap.sessions[0];
  const rank = { red: 0, amber: 1, muted: 2 };
  const items = attentionOf(snap).sort((a, b) => rank[a.level] - rank[b.level]);
  const totals = snap.queues.reduce(
    (t, q) => ({ done: t.done + q.counts.done, open: t.open + q.counts.total - q.counts.done, waiting: t.waiting + q.counts.waiting, ready: t.ready + q.counts.ready }),
    { done: 0, open: 0, waiting: 0, ready: 0 },
  );
  const recent = log.filter((e) => e.source !== 'agent' || e.level !== 'info' || !e.text.startsWith('»')).slice(-10).reverse();

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>{title}</h1>
          <p className="muted">
            {snap.project.root} · branch <code>{snap.git.branch ?? 'detached'}</code> at <code>{snap.git.head?.slice(0, 9) ?? '—'}</code>
            {snap.git.upstream && (snap.git.ahead || snap.git.behind) ? ` · ${snap.git.ahead ?? 0}↑ ${snap.git.behind ?? 0}↓ ${snap.git.upstream}` : ''}
          </p>
        </div>
      </header>

      <div className="stats">
        <div className="stat stat-done"><span className="stat-i"><Icon name="check" /></span><span className="stat-n">{totals.done}</span><span className="stat-l">done</span></div>
        <div className="stat stat-ready"><span className="stat-i"><Icon name="list" /></span><span className="stat-n">{totals.ready}</span><span className="stat-l">ready for the agent</span></div>
        <div className="stat stat-waiting"><span className="stat-i"><Icon name="tray" /></span><span className="stat-n">{totals.waiting}</span><span className="stat-l">waiting for you</span></div>
        <div className="stat stat-open"><span className="stat-i"><Icon name="stack" /></span><span className="stat-n">{totals.open}</span><span className="stat-l">open in total</span></div>
      </div>

      <Section title="Now">
        {active.length ? (
          <div className="now-list">
            {active.map((s) => (
              <NowCard
                key={s.id}
                session={s}
                now={now}
                timing={(s.task && s.queue ? snap.queues.find((q) => q.name === s.queue)?.tasks.find((t) => t.id === s.task)?.timing : null) ?? null}
              />
            ))}
          </div>
        ) : (
          <Empty>
            No agent is working in this repo right now.
            {lastSession && <> Last activity {ago(lastSession.updated, now)}{lastSession.title ? ` (${lastSession.title})` : ''}.</>}
          </Empty>
        )}
      </Section>

      {items.length > 0 && (
        <Section title="Needs attention" count={items.length}>
          <ul className="attention">
            {items.map((item, i) => {
              const link = attentionLink(item);
              return (
                <li key={i} className={`att att-${item.level}`}>
                  {link ? <a href={link}>{item.text}</a> : item.text}
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <Section title="Queues" count={snap.queues.length}>
        {snap.queues.length ? (
          <div className="cards">
            {snap.queues.map((q) => {
              const next = q.tasks.find((t) => t.id === (q.nextFix ?? q.next));
              const running = q.tasks.filter((t) => t.state === 'running');
              return (
                <a key={q.name} className="card queue-card" href={taskHref(q.name)}>
                  <div className="card-head">
                    <strong>{q.name}</strong>
                    <span className="card-head-end">
                      <VerificationBadge queue={q} />
                      <RemoveQueue queue={q} />
                    </span>
                  </div>
                  <Progress queue={q} />
                  <div className="card-counts">
                    <span>{q.counts.done}/{q.counts.total} done</span>
                    {q.counts.ready > 0 && <span>{q.counts.ready} ready</span>}
                    {q.counts.later > 0 && <span>{q.counts.later} later</span>}
                    {q.counts.waiting > 0 && <span className="amber-text">{q.counts.waiting} waiting for you</span>}
                    {q.counts.blocked + q.counts.uncommitted > 0 && <span className="red-text">{q.counts.blocked + q.counts.uncommitted} stuck</span>}
                  </div>
                  <div className="card-next small">
                    {running.length ? (
                      <><span className="live-dot" /> running <code>{running.map((t) => t.id).join(', ')}</code></>
                    ) : next ? (
                      <>next: <code>{next.id}</code> {next.title}</>
                    ) : q.counts.done === q.counts.total ? (
                      <span className="muted">all done</span>
                    ) : (
                      <span className="muted">nothing ready for the agent</span>
                    )}
                  </div>
                  <div className="muted small">
                    {q.time.tasks > 0 && <>agent time {q.time.estimated ? '≈ ' : ''}{duration(q.time.seconds)} · </>}
                    state.yaml changed {ago(q.updated, now)}
                  </div>
                </a>
              );
            })}
          </div>
        ) : (
          <Empty>No queues in <code>{snap.project.queueRoot}/</code>. Create one with <code>/spec-prep &lt;name&gt; &lt;plan&gt;</code>.</Empty>
        )}
      </Section>

      <Section title="Recent events" actions={<a className="btn btn-small" href={logHref()}>Open live log</a>}>
        {recent.length ? <div className="log compact">{recent.map((e) => <LogRow key={e.seq} event={e} queues={snap.queues.map((q) => q.name)} />)}</div> : <Empty>Nothing yet.</Empty>}
      </Section>
    </div>
  );
}
