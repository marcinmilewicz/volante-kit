import { useState } from 'react';
import type { TaskKind, WaitingItem, WorkspaceInfo } from '../../shared/types.ts';
import { KIND_HINT, projectLabel } from '../format.ts';
import { Inline, Markdown } from '../markdown.tsx';
import { taskHref } from '../router.ts';
import { CloseTaskButton } from './CloseTask.tsx';
import { Empty, KindBadge, ProjectChip, Section } from './bits.tsx';

const ORDER: TaskKind[] = ['decision', 'check', 'action', 'session'];

interface Row {
  project: { id: string; name: string };
  item: WaitingItem;
}

/** What waits for you in every project: stopped agent tasks first, then user tasks by kind. */
export function Waiting({ workspace, waiting }: { workspace: WorkspaceInfo; waiting: Record<string, WaitingItem[]> }) {
  const [only, setOnly] = useState('');
  const multi = workspace.projects.length > 1;
  const all: Row[] = workspace.projects.flatMap((p) => (waiting[p.id] ?? []).map((item) => ({ project: { id: p.id, name: projectLabel(p) }, item })));
  const rows = only ? all.filter((r) => r.project.id === only) : all;
  const items = rows.filter((r) => r.item.state === 'waiting');
  const stuck = rows.filter((r) => r.item.state === 'blocked' || r.item.state === 'uncommitted');
  const counts = new Map<string, number>();
  for (const r of all) counts.set(r.project.id, (counts.get(r.project.id) ?? 0) + 1);
  const key = (r: Row) => `${r.project.id}/${r.item.queue}/${r.item.id}`;
  const where = (r: Row) => (
    <span className="muted">
      {multi && <ProjectChip id={r.project.id} name={r.project.name} link={false} />}· {r.item.queue}
    </span>
  );

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Waiting for you</h1>
          <p className="muted">User tasks the agent cannot do{multi ? ', in every project' : ''}. Tasks that depend on them start moving again once you close them.</p>
        </div>
      </header>
      {multi && counts.size > 0 && (
        <div className="chips toolbar">
          <button type="button" className={only === '' ? 'chip active' : 'chip'} onClick={() => setOnly('')}>
            all projects <span className="count">{all.length}</span>
          </button>
          {workspace.projects.filter((p) => counts.has(p.id)).map((p) => (
            <button key={p.id} type="button" className={only === p.id ? 'chip active' : 'chip'} onClick={() => setOnly(only === p.id ? '' : p.id)}>
              {projectLabel(p)} <span className="count">{counts.get(p.id)}</span>
            </button>
          ))}
        </div>
      )}
      {stuck.length > 0 && (
        <Section title="Stopped - needs a human" count={stuck.length}>
          <div className="cards">
            {stuck.map((r) => (
              <a key={key(r)} className="card wait-card red-border" href={taskHref(r.item.queue, r.item.id, r.project.id)}>
                <div className="card-head">
                  <span><code>{r.item.id}</code> {where(r)}</span>
                  <span className="badge badge-red">{r.item.status}</span>
                </div>
                <strong>{r.item.title}</strong>
                {r.item.note && <div className="note small"><Inline text={r.item.note} /></div>}
              </a>
            ))}
          </div>
        </Section>
      )}
      {!items.length && !stuck.length && <Empty>Nothing waits for you. 🎉</Empty>}
      {ORDER.map((kind) => {
        const list = items.filter((r) => r.item.kind === kind || (kind === 'decision' && !ORDER.includes(r.item.kind)));
        if (!list.length) return null;
        return (
          <Section key={kind} title={`${kind[0]!.toUpperCase()}${kind.slice(1)}s`} count={list.length} actions={<span className="muted small">{KIND_HINT[kind]}</span>}>
            <div className="cards">
              {list.map((r) => {
                const t = r.item;
                return (
                  <a key={key(r)} className="card wait-card" href={taskHref(t.queue, t.id, r.project.id)}>
                    <div className="card-head">
                      <span><code>{t.id}</code> <KindBadge kind={t.kind} /> {where(r)}</span>
                      {t.date && <span className="muted small">{t.date}</span>}
                    </div>
                    <strong>{t.title}</strong>
                    {t.note && <div className="note small"><Markdown text={t.note} /></div>}
                    {t.done_when.length > 0 && (
                      <ul className="checklist small">
                        {t.done_when.map((d, i) => <li key={i}><Inline text={d} /></li>)}
                        {t.doneWhenTotal > t.done_when.length && <li className="muted">+{t.doneWhenTotal - t.done_when.length} more</li>}
                      </ul>
                    )}
                    <div className="wait-card-foot">
                      <span className="muted small">{t.unblocks.length > 0 ? `unblocks ${t.unblocks.join(', ')}` : ''}</span>
                      <CloseTaskButton small task={{ queue: t.queue, id: t.id, title: t.title, kind: t.kind, status: t.status, project: r.project.id }} />
                    </div>
                  </a>
                );
              })}
            </div>
          </Section>
        );
      })}
    </div>
  );
}
