import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../../shared/types.ts';
import { ago } from '../format.ts';
import { getJson, projectApi } from '../live.ts';
import { href } from '../router.ts';
import { Empty } from './bits.tsx';

function useRunFile(dir: string | null, file: string | null, live: boolean) {
  const [state, setState] = useState<{ text: string; truncated: boolean; error: string | null } | null>(null);
  useEffect(() => {
    setState(null);
    if (!dir || !file) return;
    let stop = false;
    const load = () =>
      getJson<{ text: string; truncated: boolean }>(projectApi(`run-file?dir=${encodeURIComponent(dir)}&file=${encodeURIComponent(file)}`)).then(
        (data) => !stop && setState({ ...data, error: null }),
        (error: Error) => !stop && setState({ text: '', truncated: false, error: error.message }),
      );
    load();
    const timer = live ? setInterval(load, 2000) : null;
    return () => {
      stop = true;
      if (timer) clearInterval(timer);
    };
  }, [dir, file, live]);
  return state;
}

export function Runs({ snap, dir, file, now }: { snap: Snapshot; dir: string | null; file: string | null; now: number }) {
  const run = snap.runs.find((r) => r.path === dir) ?? null;
  const entry = run?.files.find((f) => f.name === file) ?? null;
  const live = Boolean(entry && now - new Date(entry.updated).getTime() < 60_000);
  const content = useRunFile(run?.path ?? null, entry?.name ?? null, live);
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (live && pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [content, live]);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Run logs</h1>
          <p className="muted">
            Logs of the headless loop (<code>spec-run-loop.sh</code>, one file per task run and per gate run) and of <code>gates.mjs</code>, from the private
            temp directories they write to. Interactive <code>spec-batch</code> runs have no log files - follow them in the live log.
          </p>
        </div>
      </header>
      {!snap.runs.length && <Empty>No run logs for this repo in the temp directory.</Empty>}
      <div className="runs">
        <div className="run-list">
          {snap.runs.map((r) => (
            <div key={r.path} className={`card run-card ${r.path === dir ? 'selected' : ''}`}>
              <div className="card-head">
                <span>
                  <span className={`badge ${r.kind === 'gates' ? 'badge-amber' : 'badge-blue'}`}>{r.kind === 'gates' ? 'gates' : 'loop'}</span> <strong>{r.name}</strong>
                </span>
                <span className="muted small">{ago(r.updated, now)}</span>
              </div>
              <ul className="plain">
                {r.files.map((f) => (
                  <li key={f.name}>
                    <a className={r.path === dir && f.name === file ? 'active-link' : ''} href={href({ view: 'runs', project: null, dir: r.path, file: f.name })}>
                      {f.name}
                    </a>{' '}
                    <span className="muted small">{(f.size / 1024).toFixed(1)} kB · {ago(f.updated, now)}</span>
                  </li>
                ))}
                {!r.files.length && <li className="muted small">empty</li>}
              </ul>
            </div>
          ))}
        </div>
        {entry && (
          <div className="card run-view">
            <div className="card-head">
              <strong className="mono">{entry.name}</strong>
              <span className="muted small">{live ? 'growing - refreshes every 2 s' : `last change ${ago(entry.updated, now)}`}</span>
            </div>
            {content?.error && <p className="red-text">{content.error}</p>}
            {content?.truncated && <p className="muted small">Showing the last 512 kB.</p>}
            <pre ref={pre} className="run-text">{content ? content.text || '(empty)' : 'Loading…'}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
