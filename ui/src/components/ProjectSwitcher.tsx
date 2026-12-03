import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { ProjectRef, ProjectSummary, RemoteStatus } from '../../shared/types.ts';
import { projectLabel } from '../format.ts';
import { projectHref } from '../router.ts';
import { projectHue } from './bits.tsx';

/** What a project shows in the switcher: an agent working, tasks waiting, something red. */
function Signals({ summary, offline }: { summary: ProjectSummary | undefined; offline?: boolean }) {
  if (offline) return <span className="muted small" title="that machine is offline: what was last known">offline</span>;
  if (!summary) return null;
  if (summary.state === 'loading') return <span className="muted small">reading…</span>;
  const working = summary.sessions.some((s) => s.active);
  const waiting = summary.totals.waiting + summary.totals.stuck;
  const red = summary.totals.red + summary.totals.stuck;
  return (
    <span className="signals">
      {working && <span className="live-dot" title="an agent is working" />}
      {waiting > 0 && <span className={`nav-badge ${red ? 'red' : 'amber'}`} title={`${waiting} waiting for you`}>{waiting}</span>}
      {red > 0 && !waiting && <span className="nav-badge red" title="gates red or a broken queue">!</span>}
    </span>
  );
}

/**
 * The project the sidebar shows: a button with its name, opening the list of every project (a worktree under its
 * repo). A filter field appears when the list is long; Escape or a click outside closes it.
 */
export function ProjectSwitcher({ projects, summaries, selected, remotes = [] }: { projects: ProjectRef[]; summaries: Record<string, ProjectSummary>; selected: string | null; remotes?: RemoteStatus[] }) {
  const offline = (p: ProjectRef) => Boolean(p.machine && remotes.some((r) => r.name === p.machine && !r.online));
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const current = projects.find((p) => p.id === selected) ?? null;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    addEventListener('mousedown', onDown);
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('mousedown', onDown);
      removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open) setFilter('');
  }, [open]);

  // Another project chosen (a link, the back button): the list has done its job.
  useEffect(() => setOpen(false), [selected]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return needle ? projects.filter((p) => `${projectLabel(p)} ${p.root}`.toLowerCase().includes(needle)) : projects;
  }, [projects, filter]);

  const hue = (id: string) => ({ '--hue': projectHue(id) }) as CSSProperties;

  return (
    <div className="switcher" ref={box}>
      <button type="button" className="switcher-button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        {current ? (
          <>
            <span className="switcher-swatch" style={hue(current.id)} />
            <span className="switcher-name ellipsis" title={current.root}>{current.name}</span>
            {current.machine && <span className="machine-tag">{current.machine}</span>}
            <Signals summary={summaries[current.id]} offline={offline(current)} />
          </>
        ) : (
          <span className="switcher-name muted">Choose a project</span>
        )}
        <span className="switcher-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="switcher-menu" role="listbox" aria-label="Projects">
          {projects.length > 7 && (
            <input
              className="search switcher-filter"
              placeholder="Filter projects…"
              autoFocus
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                const first = shown[0];
                if (e.key === 'Enter' && first) {
                  location.hash = projectHref(first.id);
                  setOpen(false);
                }
              }}
            />
          )}
          {shown.map((p) => {
            const s = summaries[p.id];
            return (
              <a
                key={p.id}
                role="option"
                aria-selected={p.id === selected}
                className={`switcher-item${p.id === selected ? ' active' : ''}${p.worktreeOf ? ' worktree' : ''}`}
                href={projectHref(p.id)}
                onClick={() => setOpen(false)}
                title={p.root}
              >
                <span className="switcher-swatch" style={hue(p.id)} />
                <span className="grow">
                  <span className="switcher-item-name ellipsis">
                    {p.worktreeOf ? `↳ ${p.name.split(' @ ').at(-1)}` : p.name}
                    {p.machine && !p.worktreeOf && <span className="machine-tag">{p.machine}</span>}
                  </span>
                  <small className="muted ellipsis">
                    {s?.branch ?? ''}
                    {s && s.state === 'ready' ? ` · ${s.totals.done}/${s.totals.total} done` : ''}
                  </small>
                </span>
                <Signals summary={s} offline={offline(p)} />
              </a>
            );
          })}
          {!shown.length && <p className="muted small pad">No project matches.</p>}
        </div>
      )}
    </div>
  );
}
