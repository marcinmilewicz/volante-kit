// Log directories the kit writes outside the repo: the headless loop's $TMPDIR/spec-run-<queue>.XXXXXX/ and the gate
// runner's $TMPDIR/volante-kit-gates-<repo>-<time>-XXXXXX/. Both are private (mode 0700) and only listed and read here.
import { constants, existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { RunLogDir } from '../shared/types.ts';

const MAX_DIRS = 12;
const TAIL_BYTES = 512 * 1024;

/**
 * The directories of the temp directory, listed again only when it changes (a new directory changes its mtime): the
 * temp directory holds hundreds of entries, and every project of the dashboard looks at it every few seconds.
 */
const listings = new Map<string, { mtimeMs: number; at: number; names: string[] }>();
/** The temp dir changes all the time (other programs): listed at most this often, a new run shows up that much later. */
const LIST_EVERY_MS = 3000;

function tempDirs(base: string, now = Date.now()): string[] {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(base).mtimeMs;
  } catch {
    return [];
  }
  const cached = listings.get(base);
  if (cached && (cached.mtimeMs === mtimeMs || now - cached.at < LIST_EVERY_MS)) return cached.names;
  // Real directories only: a symbolic link (or a file) of that name, maybe planted by another user of a shared /tmp,
  // is never listed.
  const names = readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && (e.name.startsWith('volante-kit-gates-') || e.name.startsWith('spec-run-')))
    .map((e) => e.name);
  listings.set(base, { mtimeMs, at: now, names });
  return names;
}

/**
 * A run directory may be read: a real directory (not a symbolic link) owned by this user - the loop and the gate
 * runner create theirs with mktemp (mode 0700). Checked when listing and again right before a file is read.
 */
export function ownDirectory(path: string): boolean {
  try {
    const s = lstatSync(path);
    const uid = process.getuid?.();
    return s.isDirectory() && !s.isSymbolicLink() && (uid === undefined || s.uid === uid);
  } catch {
    return false;
  }
}

/** The repo a run directory names in its .repo file (kit 0.6.1+), by directory; null: no such file (an older kit). */
const pointers = new Map<string, string | null>();

function pointerOf(dir: string): string | null {
  if (pointers.has(dir)) return pointers.get(dir) ?? null;
  let root: string | null = null;
  try {
    const fd = openSync(join(dir, '.repo'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(4096);
      const n = readSync(fd, buffer, 0, buffer.length, 0);
      root = buffer.subarray(0, n).toString('utf8').split('\n')[0]?.trim() || null;
    } finally {
      closeSync(fd);
    }
  } catch {}
  // A directory gets its .repo right after it is created; a missing one is not cached, so it is looked for again.
  if (root !== null) pointers.set(dir, root);
  return root;
}

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The run directories of one repo. `root`: the repo; a directory whose .repo names another repo is not this repo's,
 * whatever its name. Without .repo (logs of an older kit) the name decides: the repo's directory name for the gate
 * runner, one of the repo's queue names for the loop - which two repos with the same names cannot tell apart.
 */
export function runDirs(repoName: string, queues: string[], base = tmpdir(), root: string | null = null): RunLogDir[] {
  if (!existsSync(base)) return [];
  const dirs: RunLogDir[] = [];
  const gatesPrefix = `volante-kit-gates-${repoName}-`;
  const roots = root ? new Set([root, realOf(root)]) : null;
  for (const entryName of tempDirs(base)) {
    const gates = entryName.startsWith(gatesPrefix);
    const loop = entryName.match(/^spec-run-(.+)\.[A-Za-z0-9]{6}$/);
    if (!gates && !loop?.[1]) continue;
    const path = join(base, entryName);
    if (!ownDirectory(path)) continue;
    const pointer = roots ? pointerOf(path) : null;
    if (pointer !== null && roots && !roots.has(pointer) && !roots.has(realOf(pointer))) continue;
    let kind: RunLogDir['kind'];
    let name: string;
    if (gates) {
      kind = 'gates';
      name = entryName.slice(gatesPrefix.length).replace(/-[A-Za-z0-9]{6}$/, '');
    } else if (loop?.[1] && (pointer !== null || queues.includes(loop[1]))) {
      kind = 'loop';
      name = loop[1];
    } else continue;
    try {
      const files = readdirSync(path, { withFileTypes: true })
        // .repo (and any other dotfile) is bookkeeping, not a log.
        .filter((f) => f.isFile() && !f.name.startsWith('.'))
        .map((f) => {
          const s = statSync(join(path, f.name));
          return { name: f.name, size: s.size, updated: s.mtime.toISOString() };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      const updated = files.reduce((latest, f) => (f.updated > latest ? f.updated : latest), statSync(path).mtime.toISOString());
      dirs.push({ kind, name, path, updated, files });
    } catch {
      // another user's directory, or removed meanwhile
    }
  }
  return dirs.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, MAX_DIRS);
}

/** The end of a log file, only when it lies directly in one of the listed run directories. */
export function readRunFile(dirs: RunLogDir[], dirPath: string, file: string): { text: string; truncated: boolean } | null {
  const dir = dirs.find((d) => d.path === dirPath);
  if (!dir || !dir.files.some((f) => f.name === file) || file.includes('/') || file.includes(sep)) return null;
  const full = join(dir.path, file);
  try {
    // The directory may have been swapped for a link since it was listed; the file itself is opened without following
    // a link (O_NOFOLLOW) and read only when what was opened is a regular file.
    if (!ownDirectory(dir.path)) return null;
    if (!realpathSync(full).startsWith(realpathSync(dir.path) + sep)) return null;
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return null;
      const start = Math.max(0, stat.size - TAIL_BYTES);
      const buffer = Buffer.alloc(stat.size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      return { text: buffer.toString('utf8'), truncated: start > 0 };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
