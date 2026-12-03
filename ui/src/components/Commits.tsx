import type { Snapshot } from '../../shared/types.ts';
import { ago } from '../format.ts';
import { projectApi, useFetch, useNow } from '../live.ts';
import { href, taskHref } from '../router.ts';
import { Empty } from './bits.tsx';

interface CommitData {
  header: string;
  stat: string;
  patch: string;
  truncated: boolean;
}

function Patch({ text }: { text: string }) {
  return (
    <pre className="patch">
      {text.split('\n').map((line, i) => {
        const cls = line.startsWith('+++') || line.startsWith('---') ? 'p-file' : line.startsWith('+') ? 'p-add' : line.startsWith('-') ? 'p-del' : line.startsWith('@@') ? 'p-hunk' : line.startsWith('diff ') ? 'p-diff' : '';
        return (
          <span key={i} className={cls}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

export function CommitDetail({ hash, compact = false }: { hash: string; compact?: boolean }) {
  const { data, error, loading } = useFetch<CommitData>(projectApi(`commit?hash=${encodeURIComponent(hash)}`));
  if (loading) return <p className="muted">Loading…</p>;
  if (error || !data) return <p className="red-text">{error ?? 'not found'}</p>;
  const [full, author, date, , ...body] = data.header.split('\n');
  return (
    <div className="commit-detail">
      <div className="commit-meta small muted">
        <code>{full}</code> · {author} · {date && new Date(date).toLocaleString()}
      </div>
      <pre className="commit-msg">{body.join('\n').trim()}</pre>
      <pre className="commit-stat">{data.stat}</pre>
      {compact ? (
        <a className="small" href={href({ view: 'commits', project: null, hash })}>Open the full diff →</a>
      ) : (
        <>
          <Patch text={data.patch} />
          {data.truncated && <p className="muted small">The diff is cut at 400 kB - see it with git show {hash.slice(0, 9)}.</p>}
        </>
      )}
    </div>
  );
}

export function Commits({ snap, hash }: { snap: Snapshot; hash: string | null }) {
  const now = useNow(30_000);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Commits</h1>
          <p className="muted">The last {snap.commits.length} commits on <code>{snap.git.branch ?? 'HEAD'}</code>; task commits link to their task.</p>
        </div>
      </header>
      {hash && (
        <div className="card">
          <div className="card-head">
            <strong>Commit {hash.slice(0, 9)}</strong>
            <a className="btn btn-small" href={href({ view: 'commits', project: null, hash: null })}>Close</a>
          </div>
          <CommitDetail hash={hash} />
        </div>
      )}
      {snap.commits.length ? (
        <div className="commit-list">
          {snap.commits.map((c) => (
            <div key={c.hash} className={`commit-row ${hash && c.hash.startsWith(hash) ? 'selected' : ''}`}>
              <a href={href({ view: 'commits', project: null, hash: c.hash })}><code>{c.short}</code></a>
              <span className="grow">{c.subject}</span>
              {c.tasks.map((t) => {
                const [q, id] = t.split('/');
                return <a key={t} className="badge badge-blue" href={taskHref(q ?? '', id ?? null)}>{t}</a>;
              })}
              <span className="muted small nowrap">{ago(c.date, now)}</span>
            </div>
          ))}
        </div>
      ) : (
        <Empty>No commits.</Empty>
      )}
    </div>
  );
}
