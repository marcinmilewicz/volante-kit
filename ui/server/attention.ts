// Notifications: when a task starts waiting for the user (a decision, check, action or session), or the agent stops
// on one (blocked, uncommitted). The dashboard shows a toast; the server also sends a desktop notification, so the
// user hears about it with the browser closed. Items that arrive close together become one notification.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { AttentionItem, Queue } from '../shared/types.ts';

const NEEDS_YOU = new Set(['waiting', 'blocked', 'uncommitted']);

/** Tasks that need the user now and did not before (a new queue counts as new). */
export function needsYou(before: Queue[], after: Queue[], project: { id: string; name: string }): AttentionItem[] {
  const old = new Map(before.flatMap((q) => q.tasks.map((t) => [`${q.name}/${t.id}`, t.state] as const)));
  const items: AttentionItem[] = [];
  for (const q of after) {
    for (const t of q.tasks) {
      if (!NEEDS_YOU.has(t.state) || old.get(`${q.name}/${t.id}`) === t.state) continue;
      items.push({ project: project.id, projectName: project.name, queue: q.name, task: t.id, kind: t.kind, title: t.title, state: t.state as AttentionItem['state'], note: t.note });
    }
  }
  return items;
}

function what(item: AttentionItem): string {
  if (item.state === 'blocked') return 'the agent is blocked';
  if (item.state === 'uncommitted') return 'the commit was rejected';
  return `${item.kind} waits for you`;
}

/**
 * One notification for a batch: the task itself when it is one, a count and the ids when there are more. Items of
 * several projects (one dashboard over many repos) name the project of every queue.
 */
export function notificationText(items: AttentionItem[]): { title: string; body: string } {
  const first = items[0];
  if (items.length === 1 && first) {
    return { title: `${first.projectName} · ${first.queue}: ${what(first)}`, body: `${first.task} ${first.title}` };
  }
  const stuck = items.filter((i) => i.state !== 'waiting').length;
  const projects = [...new Set(items.map((i) => i.projectName))];
  const one = projects.length === 1;
  const queues = [...new Set(items.map((i) => (one ? i.queue : `${i.projectName}/${i.queue}`)))];
  const ids = items.map((i) => i.task);
  const shown = ids.length > 6 ? `${ids.slice(0, 6).join(', ')} +${ids.length - 6}` : ids.join(', ');
  return {
    title: `${one ? `${projects[0]}: ` : ''}${items.length} tasks wait for you${stuck ? ` (${stuck} stopped)` : ''}`,
    body: `${queues.join(', ')}: ${shown}`,
  };
}

export type Send = (title: string, body: string, url: string | null) => void;

function onPath(command: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, command)));
}

/**
 * The desktop notifier of this machine, or null. Everything is passed as separate arguments (execFile, no shell, no
 * AppleScript string building), so a task title cannot inject a command.
 */
export function desktopSender(): { via: string; send: Send } | null {
  const run = (command: string, args: string[]) => execFile(command, args, { timeout: 10_000 }, () => {});
  if (process.platform === 'darwin' && onPath('terminal-notifier')) {
    return {
      via: 'terminal-notifier',
      send: (title, body, url) => run('terminal-notifier', ['-title', title, '-message', body, '-group', 'volante-kit', ...(url ? ['-open', url] : [])]),
    };
  }
  if (process.platform === 'darwin') {
    return {
      via: 'Notification Center',
      send: (title, body) =>
        run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, body]),
    };
  }
  if (onPath('notify-send')) {
    return { via: 'notify-send', send: (title, body) => run('notify-send', ['--app-name=volante-kit', '--', title, body]) };
  }
  return null;
}

/** Collects items and sends one notification once nothing new came for `quietMs`. */
export class Notifier {
  private pending: AttentionItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  url: string | null = null;
  private send: Send | null;
  private quietMs: number;
  /** How notifications are sent (e.g. "Notification Center"), null when they are off. */
  readonly via: string | null;

  constructor(send: Send | null, quietMs = 3000, via: string | null = null) {
    this.send = send;
    this.quietMs = quietMs;
    this.via = send ? via : null;
  }

  add(items: AttentionItem[]) {
    if (!this.send || !items.length) return;
    const key = (i: AttentionItem) => `${i.project}/${i.queue}/${i.task}/${i.state}`;
    const known = new Set(this.pending.map(key));
    this.pending.push(...items.filter((i) => !known.has(key(i))));
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.quietMs);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const items = this.pending;
    this.pending = [];
    if (!items.length || !this.send) return;
    const { title, body } = notificationText(items);
    const e = encodeURIComponent;
    const first = items[0]!;
    const link = !this.url ? null : items.length === 1 ? `${this.url}/#/p/${e(first.project)}/queue/${e(first.queue)}/${e(first.task)}` : `${this.url}/#/waiting`;
    this.send(title, body, link);
  }
}
