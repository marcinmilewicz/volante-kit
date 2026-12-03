import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Commit, GitInfo } from '../shared/types.ts';

export function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    }).trimEnd();
  } catch {
    return null;
  }
}

export function repoRoot(dir: string): string | null {
  return git(dir, ['rev-parse', '--show-toplevel']);
}

export function head(root: string): string | null {
  return git(root, ['rev-parse', 'HEAD']);
}

function gitAsync(root: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout.trimEnd()));
  });
}

/** The slow part of gitInfo (`git status`, upstream counts), without blocking the server. */
export async function gitInfoAsync(root: string): Promise<GitInfo> {
  const [branch, headHash, status, upstream] = await Promise.all([
    gitAsync(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
    gitAsync(root, ['rev-parse', 'HEAD']),
    gitAsync(root, ['status', '--porcelain=v1', '--untracked-files=no']),
    gitAsync(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
  ]);
  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream) {
    const counts = await gitAsync(root, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    if (counts) [behind, ahead] = counts.split(/\s+/).map(Number) as [number, number];
  }
  return { branch: branch || null, head: headHash, dirty: status ? status.split('\n').map((l) => l.slice(3)) : [], ahead, behind, upstream };
}

export function gitInfo(root: string): GitInfo {
  const branch = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const status = git(root, ['status', '--porcelain=v1', '--untracked-files=no']) ?? '';
  const upstream = git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  let ahead: number | null = null;
  let behind: number | null = null;
  if (upstream) {
    const counts = git(root, ['rev-list', '--left-right', '--count', `${upstream}...HEAD`]);
    if (counts) [behind, ahead] = counts.split(/\s+/).map(Number) as [number, number];
  }
  return {
    branch: branch || null,
    head: head(root),
    dirty: status ? status.split('\n').map((line) => line.slice(3)) : [],
    ahead,
    behind,
    upstream,
  };
}

const SEP = '\x1f';

export function recentCommits(root: string, limit = 60, range?: string): Commit[] {
  const args = ['log', `--max-count=${limit}`, `--format=%H${SEP}%h${SEP}%s${SEP}%an${SEP}%aI`];
  if (range) args.push(range);
  const out = git(root, args);
  if (!out) return [];
  return out.split('\n').map((line) => {
    const [hash = '', short = '', subject = '', author = '', date = ''] = line.split(SEP);
    return { hash, short, subject, author, date, tasks: [] };
  });
}

export function isAncestor(root: string, older: string, newer: string): boolean {
  return git(root, ['merge-base', '--is-ancestor', older, newer]) !== null;
}

const HASH = /^[0-9a-f]{7,40}$/;

/** `git show --stat` of one commit plus its patch, capped; null for anything that is not a commit hash. */
export function showCommit(root: string, hash: string): { header: string; stat: string; patch: string; truncated: boolean } | null {
  if (!HASH.test(hash)) return null;
  const header = git(root, ['show', '-s', '--format=%H%n%an%n%aI%n%n%B', hash]);
  if (header === null) return null;
  const stat = git(root, ['show', '--stat', '--format=', hash]) ?? '';
  const full = git(root, ['show', '--format=', '--patch', hash]) ?? '';
  const limit = 400_000;
  return { header, stat, patch: full.slice(0, limit), truncated: full.length > limit };
}

export interface CommitTimes {
  /** Commit time (unix seconds) and the first parent's time, by any 7+ character prefix of the hash. */
  lookup(hash: string): { time: number; parentTime: number | undefined } | null;
}

/** Times of the last `limit` commits of HEAD, for duration estimates of task commits. One git call. */
export function commitTimes(root: string, limit = 5000): CommitTimes {
  const out = git(root, ['log', `--max-count=${limit}`, '--format=%H %ct %P']) ?? '';
  const time = new Map<string, number>();
  const parent = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [hash, ct, first] = line.split(' ');
    if (!hash || !ct) continue;
    time.set(hash, Number(ct));
    if (first) parent.set(hash, first);
  }
  const byPrefix = new Map<string, string[]>();
  for (const hash of time.keys()) byPrefix.set(hash.slice(0, 7), [...(byPrefix.get(hash.slice(0, 7)) ?? []), hash]);
  return {
    lookup(hash) {
      const full = byPrefix.get(hash.slice(0, 7))?.find((h) => h.startsWith(hash));
      if (!full) return null;
      const p = parent.get(full);
      return { time: time.get(full)!, parentTime: p ? time.get(p) : undefined };
    },
  };
}

/**
 * HEAD and the branch read from the files in .git, without starting git: the dashboard checks them every second,
 * and on a busy machine one `git rev-parse` can take longer than that.
 */
export class HeadReader {
  private gitDir: string | null;
  private commonDir: string | null;
  private root: string;

  constructor(root: string) {
    this.root = root;
    this.gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
    const common = git(root, ['rev-parse', '--git-common-dir']);
    this.commonDir = common ? (common.startsWith('/') ? common : join(root, common)) : this.gitDir;
  }

  private refHash(ref: string): string | null {
    for (const dir of [this.gitDir, this.commonDir]) {
      if (!dir) continue;
      const file = join(dir, ref);
      if (existsSync(file)) return readFileSync(file, 'utf8').trim() || null;
    }
    const packed = this.commonDir ? join(this.commonDir, 'packed-refs') : null;
    if (packed && existsSync(packed)) {
      const line = readFileSync(packed, 'utf8').split('\n').find((l) => l.endsWith(` ${ref}`));
      if (line) return line.split(' ')[0] ?? null;
    }
    return null;
  }

  read(): { head: string | null; branch: string | null } {
    try {
      if (!this.gitDir) throw new Error('no git dir');
      const text = readFileSync(join(this.gitDir, 'HEAD'), 'utf8').trim();
      if (!text.startsWith('ref: ')) return { head: /^[0-9a-f]{40,64}$/.test(text) ? text : null, branch: null };
      const ref = text.slice(5);
      return { head: this.refHash(ref), branch: ref.replace(/^refs\/heads\//, '') };
    } catch {
      return { head: head(this.root), branch: git(this.root, ['symbolic-ref', '--short', '-q', 'HEAD']) || null };
    }
  }
}
