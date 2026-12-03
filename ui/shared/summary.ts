// What needs a look in a project, and the small summary of a project that the views over all projects use. Plain
// functions of a Snapshot, shared by the server (which streams summaries) and the app (the project page).
import type { AttentionEntry, ProjectSummary, Snapshot, WaitingItem } from './types.ts';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Config errors, a kit/lock mismatch, broken queues, red gates, stopped tasks, waiting tasks, unverified work. */
export function attentionOf(snap: Snapshot): AttentionEntry[] {
  const items: AttentionEntry[] = [];
  const at = (level: AttentionEntry['level'], text: string, queue: string | null = null, task: string | null = null, waiting = false) =>
    items.push({ level, text, queue, task, ...(waiting ? { waiting } : {}) });
  for (const e of snap.project.configErrors) at('red', e);
  const { kitVersion, lockVersion } = snap.project;
  if (lockVersion && kitVersion && lockVersion !== kitVersion) {
    at('amber', `skills come from volante-kit ${lockVersion}, the kit here is ${kitVersion} - run \`volante-kit sync\``);
  }
  for (const q of snap.queues) {
    if (q.error) at('red', `${q.name}: ${q.error}`, q.name);
    else if (q.lint.errors.length) at('red', `${q.name}: ${plural(q.lint.errors.length, 'lint error')} - the loop stops on it`, q.name);
    if (q.verification?.status === 'red') {
      at('red', `${q.name}: gates red (${q.verification.failed.join(', ')})${q.nextFix ? `, next fix ${q.nextFix}` : ''}`, q.name, q.nextFix);
    }
    for (const t of q.tasks) if (t.state === 'blocked' || t.state === 'uncommitted') at('red', `${q.name}/${t.id} is ${t.state}: ${t.title}`, q.name, t.id);
    if (q.counts.waiting) at('amber', `${q.name}: ${plural(q.counts.waiting, 'task')} waiting for you`, q.name, null, true);
    if (q.pending.pending && q.verification?.status !== 'red' && q.pending.tasks.length) {
      at('muted', `${q.name}: ${plural(q.pending.tasks.length, 'done task')} not verified yet (${q.pending.reason})`, q.name);
    }
  }
  if (snap.git.dirty.length) at('muted', `${plural(snap.git.dirty.length, 'tracked file')} with uncommitted changes`);
  return items;
}

export function summarize(id: string, snap: Snapshot): ProjectSummary {
  const totals = { queues: snap.queues.length, total: 0, done: 0, ready: 0, waiting: 0, stuck: 0, running: 0, red: 0 };
  const running: ProjectSummary['running'] = [];
  let updated: string | null = null;
  const later = (iso: string | null) => {
    if (iso && (!updated || iso > updated)) updated = iso;
  };
  for (const q of snap.queues) {
    totals.total += q.counts.total;
    totals.done += q.counts.done;
    totals.ready += q.counts.ready;
    totals.waiting += q.counts.waiting;
    totals.stuck += q.counts.blocked + q.counts.uncommitted;
    totals.running += q.counts.running;
    if (q.verification?.status === 'red' || q.error || q.lint.errors.length) totals.red += 1;
    later(q.updated);
    for (const t of q.tasks) if (t.state === 'running') running.push({ queue: q.name, task: t });
  }
  const active = snap.sessions.filter((s) => s.active);
  const latest = snap.sessions[0];
  const sessions = latest && !latest.active ? [...active, latest] : active;
  for (const s of sessions) later(s.updated);
  return {
    id,
    state: 'ready',
    name: snap.project.name,
    root: snap.project.root,
    branch: snap.git.branch,
    totals,
    sessions,
    running,
    attention: attentionOf(snap),
    skillsPath: snap.project.skillsPath,
    updated,
  };
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** User tasks that wait and agent tasks that stopped, compact (see WaitingItem). */
export function waitingOf(snap: Snapshot): WaitingItem[] {
  const items: WaitingItem[] = [];
  for (const q of snap.queues) {
    for (const t of q.tasks) {
      if (t.state !== 'waiting' && t.state !== 'blocked' && t.state !== 'uncommitted') continue;
      items.push({
        queue: q.name,
        id: t.id,
        title: t.title,
        kind: t.kind,
        state: t.state,
        status: t.status,
        date: t.date,
        note: t.note === null ? null : cut(t.note, 600),
        done_when: t.done_when.slice(0, 5).map((d) => cut(d, 240)),
        doneWhenTotal: t.done_when.length,
        unblocks: t.unblocks,
      });
    }
  }
  return items;
}
