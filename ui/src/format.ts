import type { ProjectRef, RemoteStatus, TaskKind, TaskState, WorkspaceInfo } from '../shared/types.ts';

/** A project's name as the dashboard shows it: with its machine for a project of another machine's dashboard. */
export function projectLabel(p: Pick<ProjectRef, 'name' | 'machine'>): string {
  return p.machine ? `${p.name} (${p.machine})` : p.name;
}

/** The remote a project comes from, when that machine is offline now. */
export function offlineRemote(ws: WorkspaceInfo | null, p: Pick<ProjectRef, 'machine'> | null | undefined): RemoteStatus | null {
  if (!ws || !p?.machine) return null;
  const remote = ws.remotes.find((r) => r.name === p.machine);
  return remote && !remote.online ? remote : null;
}

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

export function clock(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function day(iso: string): string {
  return new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export const STATE_LABEL: Record<TaskState, string> = {
  running: 'running',
  ready: 'ready',
  later: 'later',
  waiting: 'waiting for you',
  blocked: 'blocked',
  uncommitted: 'uncommitted',
  done: 'done',
};

export const KIND_LABEL: Record<TaskKind, string> = {
  task: 'task',
  fix: 'fix',
  decision: 'decision',
  action: 'action',
  session: 'session',
  check: 'check',
};

export const KIND_HINT: Record<TaskKind, string> = {
  task: 'the agent builds it',
  fix: 'the agent makes a red gate green',
  decision: 'you pick an option',
  action: 'you do something outside the repo',
  session: 'you work on it live with an agent',
  check: 'you check it by eye, on a device or in production',
};

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** 45 s · 12 min · 1 h 05 min; `precise` adds seconds under an hour (12 min 05 s). */
export function duration(seconds: number, precise = false): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return precise ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
