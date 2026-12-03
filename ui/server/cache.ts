// Results that survive a restart of the dashboard: what a transcript says about task runs (by its size and mtime) and
// the lint/verification of a queue (by HEAD and its files' mtimes). Both are pure functions of files that did not
// change, so a restart reads only what changed - not 1200 transcripts and one `git` per queue of every repo.
// The files live in ~/.cache/volante-kit/ui (or $XDG_CACHE_HOME); losing them costs one slow start, nothing else.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'volante-kit', 'ui');
}

const VERSION = 1;
const SAVE_AFTER_MS = 10_000;

/** One JSON file of entries; saved a while after a change (and on flush), whole, through a rename. */
export class DiskCache<T> {
  private path: string | null;
  private of: string;
  private data: Record<string, T> = {};
  private timer: NodeJS.Timeout | null = null;

  /** `dir` null: an in-memory cache only (tests, --no-cache). `name`: what it caches, `of`: for which path. */
  constructor(dir: string | null, name: string, of: string) {
    this.of = of;
    this.path = dir ? join(dir, `${name}-${createHash('sha1').update(of).digest('hex').slice(0, 16)}.json`) : null;
    if (!this.path) return;
    try {
      const file = JSON.parse(readFileSync(this.path, 'utf8')) as { version?: number; of?: string; data?: Record<string, T> };
      if (file.version === VERSION && file.of === of && file.data) this.data = file.data;
    } catch {}
  }

  get(key: string): T | undefined {
    return this.data[key];
  }

  /** Replaces all entries (the caller keeps only what still exists) and saves later. */
  replace(data: Record<string, T>) {
    this.data = data;
    this.schedule();
  }

  set(key: string, value: T) {
    this.data[key] = value;
    this.schedule();
  }

  private schedule() {
    if (!this.path || this.timer) return;
    this.timer = setTimeout(() => this.flush(), SAVE_AFTER_MS);
    this.timer.unref?.();
  }

  flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.path) return;
    try {
      mkdirSync(join(this.path, '..'), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: VERSION, of: this.of, data: this.data }));
      renameSync(tmp, this.path);
    } catch {
      // a read-only home: the cache stays in memory
    }
  }
}
