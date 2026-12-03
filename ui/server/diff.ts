// What changed between two snapshots, as log lines: a task moved, a task was added, the gates ran, new runs started.
import type { Queue, RunLogDir, Task } from '../shared/types.ts';
import type { NewEvent } from './sessions.ts';

const now = () => new Date().toISOString();

function statusEvent(queue: string, before: Task, after: Task): NewEvent | null {
  if (before.status === after.status) return null;
  const level = after.status === 'done' ? 'success' : after.status === 'blocked' || after.status === 'uncommitted' ? 'error' : after.status === 'waiting' ? 'warn' : 'info';
  const commit = after.commit && after.commit !== before.commit ? ` (commit ${after.commit.slice(0, 9)})` : '';
  const note = after.note && after.note !== before.note ? ` - ${after.note.slice(0, 200)}` : '';
  return { time: now(), source: 'queue', level, scope: queue, task: after.id, text: `${after.id} ${before.status} → ${after.status}${commit}: ${after.title}${note}` };
}

export function diffQueues(before: Queue[], after: Queue[]): NewEvent[] {
  const events: NewEvent[] = [];
  const old = new Map(before.map((q) => [q.name, q]));
  for (const q of after) {
    const prev = old.get(q.name);
    if (!prev) {
      events.push({ time: now(), source: 'queue', level: 'info', scope: q.name, task: null, text: `queue ${q.name} appeared (${q.tasks.length} tasks)` });
      continue;
    }
    if (q.error && q.error !== prev.error) {
      events.push({ time: now(), source: 'queue', level: 'error', scope: q.name, task: null, text: `state.yaml cannot be read: ${q.error}` });
    }
    const tasks = new Map(prev.tasks.map((t) => [t.id, t]));
    for (const t of q.tasks) {
      const was = tasks.get(t.id);
      if (!was) {
        const kind = t.kind === 'task' ? '' : ` (${t.kind})`;
        events.push({ time: now(), source: 'queue', level: t.kind === 'fix' ? 'warn' : 'info', scope: q.name, task: t.id, text: `${t.id} added${kind}: ${t.title}` });
        continue;
      }
      const status = statusEvent(q.name, was, t);
      if (status) events.push(status);
      else if (t.note !== was.note && t.note) {
        events.push({ time: now(), source: 'queue', level: 'info', scope: q.name, task: t.id, text: `${t.id} note: ${t.note.slice(0, 200)}` });
      }
    }
    for (const t of prev.tasks) {
      if (!q.tasks.some((x) => x.id === t.id)) events.push({ time: now(), source: 'queue', level: 'warn', scope: q.name, task: t.id, text: `${t.id} removed from state.yaml` });
    }
    const v = q.verification;
    const pv = prev.verification;
    if (v && (v.commit !== pv?.commit || v.status !== pv?.status)) {
      const at = v.commit ? ` at ${v.commit.slice(0, 9)}` : '';
      events.push(
        v.status === 'green'
          ? { time: now(), source: 'gates', level: 'success', scope: q.name, task: null, text: `gates green${at}` }
          : { time: now(), source: 'gates', level: 'error', scope: q.name, task: null, text: `gates red${at}: ${v.failed.join(', ') || '?'}` },
      );
    }
    const newErrors = q.lint.errors.filter((e) => !prev.lint.errors.includes(e));
    for (const e of newErrors.slice(0, 5)) events.push({ time: now(), source: 'queue', level: 'error', scope: q.name, task: null, text: `lint: ${e}` });
  }
  return events;
}

export function diffRuns(before: RunLogDir[], after: RunLogDir[]): NewEvent[] {
  const events: NewEvent[] = [];
  const old = new Map(before.map((d) => [d.path, d]));
  for (const d of after) {
    const prev = old.get(d.path);
    const known = new Set(prev?.files.map((f) => f.name) ?? []);
    if (!prev) {
      events.push({ time: now(), source: d.kind === 'gates' ? 'gates' : 'system', level: 'info', scope: d.name, task: null, text: d.kind === 'gates' ? `gate run started (logs ${d.path})` : `headless loop for ${d.name} (logs ${d.path})` });
    }
    for (const f of d.files) {
      if (known.has(f.name) || !prev) continue;
      const task = f.name.match(/(T\d+-[A-Za-z0-9]+)\.log$/)?.[1] ?? null;
      const text = d.kind === 'gates' ? `gate ${f.name.replace(/\.log$/, '')} running` : task ? `loop: run ${task} started` : `loop: ${f.name}`;
      events.push({ time: now(), source: d.kind === 'gates' ? 'gates' : 'system', level: 'info', scope: d.name, task, text });
    }
  }
  return events;
}
