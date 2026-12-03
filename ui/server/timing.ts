// How long tasks took: every agent run of a task (a spec-run subagent of spec-batch, one `claude -p` of the headless
// loop, a `/spec-run <queue> <id>` session) is one transcript whose prompt names the queue and the task. Its first and
// last timestamps are the run. Only the head and the tail of each transcript are read, and cached by size and mtime.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { TaskRun, TaskTiming } from '../shared/types.ts';
import type { DiskCache } from './cache.ts';
import { ACTIVE_MS, parseLine, runOfPrompt } from './sessions.ts';

export { runOfPrompt };

const FIRST_BYTES = 8 * 1024;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;
/** Without transcripts: a task commit closer than this to its parent commit is an estimate of the task's time. */
export const COMMIT_GAP_MAX_S = 3 * 60 * 60;

interface FileRun {
  queue: string;
  task: string;
  start: string;
  end: string;
  active: boolean;
}

interface Cached {
  key: string;
  run: FileRun | null;
  /** An old transcript is not looked at again before this time (ms). */
  until: number;
}

/** A transcript or session directory untouched this long is old: a resumed session takes up to OLD_RECHECK_MS to count. */
const OLD_MS = 60 * 60 * 1000;
const OLD_RECHECK_MS = 2 * 60 * 1000;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function read(path: string, start: number, length: number): string {
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return buffer.toString('utf8');
}

function timestampOf(line: string): string | null {
  const m = line.match(/"timestamp":"([^"]+)"/);
  return m?.[1] && !Number.isNaN(Date.parse(m[1])) ? m[1] : null;
}

function finished(path: string): boolean {
  try {
    return Boolean(JSON.parse(readFileSync(path.replace(/\.jsonl$/, '.meta.json'), 'utf8')).finished);
  } catch {
    return false;
  }
}

/** The start time and the run of a transcript head, or `undefined` when the head holds no prompt yet. */
function headRun(text: string, complete: boolean): { start: string | null; run: { queue: string; task: string } | null } | undefined {
  const lines = text.split('\n');
  // A cut-off last line is not parsed: the bigger read will see it whole.
  if (!complete) lines.pop();
  let start: string | null = null;
  for (const line of lines.slice(0, 80)) {
    start ??= timestampOf(line);
    const prompt = parseLine(line, '', '').prompt;
    if (prompt !== undefined) return { start, run: runOfPrompt(prompt) };
  }
  return complete ? { start, run: null } : undefined;
}

/** The run a transcript holds, or null when its prompt is not a task run. */
export function readRun(path: string, size: number, mtimeMs: number, now = Date.now()): FileRun | null {
  // The prompt is the 4th or 5th line, a few KB in: a small read settles almost every transcript (most are no runs),
  // the full head only a transcript whose first lines are long.
  const found = headRun(read(path, 0, Math.min(size, FIRST_BYTES)), size <= FIRST_BYTES) ?? headRun(read(path, 0, Math.min(size, HEAD_BYTES)), true);
  const { start = null, run = null } = found ?? {};
  if (!run || !start) return null;
  const tail = read(path, Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES)).split('\n');
  let end: string | null = null;
  for (let i = tail.length - 1; i >= 0 && !end; i--) end = timestampOf(tail[i] ?? '');
  const active = now - mtimeMs < ACTIVE_MS && !finished(path);
  return { ...run, start, end: end ?? start, active };
}

/** What a finished transcript holds, kept on disk across restarts: [size, mtimeMs, run]. */
export type RunEntry = [number, number, FileRun | null];

export class TaskTimer {
  private cache = new Map<string, Cached>();
  private subdirs = new Map<string, { files: string[]; until: number }>();
  private dir: string | null;
  private disk: DiskCache<RunEntry> | null;
  private unsaved = false;

  constructor(dir: string | null, disk: DiskCache<RunEntry> | null = null) {
    this.dir = dir;
    this.disk = disk;
  }

  /**
   * Every transcript, from a listing that skips what cannot have changed: a session directory untouched for an hour
   * is not listed again for OLD_RECHECK_MS (its subagents finished long ago), and an old transcript is not stat-ed
   * again for that long either. A big repo has 1200 transcripts; this runs with every rebuild.
   */
  private files(now: number): string[] {
    const dir = this.dir;
    if (!dir || !existsSync(dir)) return [];
    const out: string[] = [];
    const sessions = new Set<string>();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(join(dir, entry.name));
      else if (entry.isDirectory()) {
        const session = join(dir, entry.name);
        sessions.add(session);
        const known = this.subdirs.get(session);
        if (known && now < known.until) {
          out.push(...known.files);
          continue;
        }
        const sub = join(session, 'subagents');
        let files: string[] = [];
        try {
          files = readdirSync(sub).filter((f) => f.endsWith('.jsonl')).map((f) => join(sub, f));
        } catch {}
        const changed = Math.max(mtimeOf(session), mtimeOf(sub));
        this.subdirs.set(session, { files, until: now - changed > OLD_MS ? now + OLD_RECHECK_MS : 0 });
        out.push(...files);
      }
    }
    for (const session of this.subdirs.keys()) if (!sessions.has(session)) this.subdirs.delete(session);
    return out;
  }

  /** Every task run found in the transcripts, refreshed for files that changed since the last call. */
  runs(now = Date.now()): FileRun[] {
    const seen = new Set<string>();
    const runs: FileRun[] = [];
    for (const path of this.files(now)) {
      seen.add(path);
      let cached = this.cache.get(path);
      if (cached && now < cached.until) {
        if (cached.run) runs.push(cached.run);
        continue;
      }
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      const recent = now - stat.mtimeMs < ACTIVE_MS;
      // An active run is re-read every time (its end moves); a finished one only when the file changed.
      const key = `${stat.size}:${stat.mtimeMs}:${recent}`;
      if (!cached || cached.key !== key || recent) {
        const saved = !cached && !recent && this.dir ? this.disk?.get(relative(this.dir, path)) : undefined;
        let run: FileRun | null = null;
        if (saved && saved[0] === stat.size && saved[1] === stat.mtimeMs) run = saved[2];
        else {
          try {
            run = readRun(path, stat.size, stat.mtimeMs, now);
          } catch {}
          if (!recent) this.unsaved = true;
        }
        cached = { key, run, until: 0 };
        this.cache.set(path, cached);
      }
      cached.until = now - stat.mtimeMs > OLD_MS ? now + OLD_RECHECK_MS : 0;
      if (cached.run) runs.push(cached.run);
    }
    for (const path of this.cache.keys()) if (!seen.has(path)) this.cache.delete(path);
    if (this.unsaved && this.disk && this.dir) {
      this.unsaved = false;
      const entries: Record<string, RunEntry> = {};
      for (const [path, c] of this.cache) {
        const [size, mtimeMs, recent] = c.key.split(':');
        if (recent === 'false') entries[relative(this.dir, path)] = [Number(size), Number(mtimeMs), c.run];
      }
      this.disk.replace(entries);
    }
    return runs;
  }
}

/**
 * Per "<queue>/<id>": the runs of a task. A run whose queue is not one of `queues` is dropped; a queue named only by
 * its last path segment is matched by name.
 */
export function timingsByTask(runs: FileRun[], queues: string[], now = Date.now()): Map<string, TaskTiming> {
  const byKey = new Map<string, TaskRun[]>();
  for (const r of runs) {
    if (!queues.includes(r.queue)) continue;
    const key = `${r.queue}/${r.task}`;
    byKey.set(key, [...(byKey.get(key) ?? []), { start: r.start, end: r.end, active: r.active }]);
  }
  const out = new Map<string, TaskTiming>();
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.start.localeCompare(b.start));
    const done = list.filter((r) => !r.active);
    const seconds = done.reduce((sum, r) => sum + Math.max(0, (Date.parse(r.end) - Date.parse(r.start)) / 1000), 0);
    const running = list.find((r) => r.active) ?? null;
    out.set(key, {
      source: 'agent',
      seconds: Math.round(seconds + (running ? Math.max(0, (now - Date.parse(running.start)) / 1000) : 0)),
      finishedSeconds: Math.round(seconds),
      runningSince: running?.start ?? null,
      runs: list,
    });
  }
  return out;
}

/** The estimate without transcripts: from the parent commit to the task commit, when that gap is plausible. */
export function commitTiming(commitTime: number | undefined, parentTime: number | undefined): TaskTiming | null {
  if (commitTime === undefined || parentTime === undefined) return null;
  const seconds = commitTime - parentTime;
  if (seconds <= 0 || seconds > COMMIT_GAP_MAX_S) return null;
  const run = { start: new Date(parentTime * 1000).toISOString(), end: new Date(commitTime * 1000).toISOString(), active: false };
  return { source: 'commits', seconds, finishedSeconds: seconds, runningSince: null, runs: [run] };
}
