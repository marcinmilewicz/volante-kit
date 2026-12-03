// Which projects one dashboard shows. The list lives with the user, not in a project: ~/.config/volante-kit/ui.json
// (or $XDG_CONFIG_HOME) names repos and directories to scan - paths of one machine, which a project's committed
// .volante-kit/config.json must never hold. A scan finds every checkout with a .volante-kit/config.json (and a .git)
// down to a depth, plus the git worktrees of each (an agent working in a worktree writes its own transcripts and its
// own state.yaml there).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProjectRef } from '../shared/types.ts';

export interface ScanRoot {
  path: string;
  depth: number;
}

export interface WorkspaceFile {
  scan: ScanRoot[];
  repos: string[];
  exclude: string[];
  /** Also show the git worktrees of the repos found (default true). */
  worktrees: boolean;
  /** Other machines' dashboards to show the projects of: {"name": "mac", "url": "https://mac.tailnet.ts.net:4317"}. */
  remotes: RemoteConfig[];
}

export interface RemoteConfig {
  name: string;
  url: string;
}

const REMOTE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

export const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 6;
/** Directories a scan never enters: dependencies and build output hold no projects, and some hold thousands of dirs. */
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage', 'tmp', 'Library', 'Applications']);
const KEYS = new Set(['$schema', 'scan', 'repos', 'exclude', 'worktrees', 'remotes']);

export function configDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'volante-kit');
}

export function configPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(configDir(env, home), 'ui.json');
}

export function expandHome(path: string, home = homedir()): string {
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  return path;
}

const emptyFile = (): WorkspaceFile => ({ scan: [], repos: [], exclude: [], worktrees: true, remotes: [] });

/** ui.json, validated like the kit's config: a closed list of keys, every problem reported, nothing thrown. */
export function readWorkspaceFile(path: string | null, home = homedir()): { file: WorkspaceFile; errors: string[]; exists: boolean } {
  const file = emptyFile();
  if (!path || !existsSync(path)) return { file, errors: [], exists: false };
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { file, errors: [`${path}: ${(error as Error).message}`], exists: true };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { file, errors: [`${path}: must be an object`], exists: true };
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!KEYS.has(key)) errors.push(`${path}: unknown key "${key}" (known: scan, repos, exclude, worktrees, remotes)`);
  const abs = (p: string, what: string): string | null => {
    const full = expandHome(p, home);
    if (!isAbsolute(full)) {
      errors.push(`${path}: ${what} "${p}" must be absolute or start with ~/`);
      return null;
    }
    return resolve(full);
  };
  const list = (key: string): unknown[] => {
    if (obj[key] === undefined) return [];
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
    errors.push(`${path}: "${key}" must be a list`);
    return [];
  };
  for (const entry of list('scan')) {
    const spec = typeof entry === 'string' ? { path: entry } : entry;
    if (!spec || typeof spec !== 'object' || typeof (spec as { path?: unknown }).path !== 'string') {
      errors.push(`${path}: a scan entry is a path or {"path": ..., "depth": n}`);
      continue;
    }
    const { path: p, depth = DEFAULT_DEPTH } = spec as { path: string; depth?: unknown };
    if (typeof depth !== 'number' || !Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH) {
      errors.push(`${path}: the depth of scan "${p}" must be a whole number from 0 to ${MAX_DEPTH}`);
      continue;
    }
    const full = abs(p, 'scan path');
    if (full) file.scan.push({ path: full, depth });
  }
  for (const entry of list('repos')) {
    if (typeof entry !== 'string') errors.push(`${path}: "repos" holds paths`);
    else {
      const full = abs(entry, 'repo');
      if (full) file.repos.push(full);
    }
  }
  for (const entry of list('exclude')) {
    if (typeof entry !== 'string') errors.push(`${path}: "exclude" holds paths or globs`);
    else {
      const full = abs(entry, 'exclude');
      if (full) file.exclude.push(full);
    }
  }
  if (obj.worktrees !== undefined) {
    if (typeof obj.worktrees === 'boolean') file.worktrees = obj.worktrees;
    else errors.push(`${path}: "worktrees" must be true or false`);
  }
  for (const entry of list('remotes')) {
    const { name, url } = (entry && typeof entry === 'object' ? entry : {}) as { name?: unknown; url?: unknown };
    const remote = checkRemote(name, url);
    if (typeof remote === 'string') {
      errors.push(`${path}: ${remote}`);
      continue;
    }
    if (file.remotes.some((r) => r.name === remote.name)) {
      errors.push(`${path}: remote "${remote.name}" is listed twice`);
      continue;
    }
    file.remotes.push(remote);
  }
  return { file, errors, exists: true };
}

/** One entry of `remotes`: the remote with its url reduced to the origin, or what is wrong with it. */
export function checkRemote(name: unknown, url: unknown): RemoteConfig | string {
  if (typeof name !== 'string' || !REMOTE_NAME.test(name)) {
    return 'a remote is {"name": "mac", "url": "https://..."} - the name in lower case letters, digits and -, at most 31';
  }
  let parsed: URL | null = null;
  try {
    parsed = typeof url === 'string' ? new URL(url) : null;
  } catch {}
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.pathname !== '/' || parsed.search || parsed.username) {
    return `the url of remote "${name}" must be http(s)://host[:port] - the address of its dashboard`;
  }
  return { name, url: parsed.origin };
}

/** An exclude entry: a directory (and everything under it), or a glob with * (one segment) and ** (any depth). */
export function excluder(patterns: string[]): (path: string) => boolean {
  const res = patterns.map((p) => {
    const body = p
      .replace(/\/+$/, '')
      .split(/(\*\*|\*|\?)/)
      .map((part) => (part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('');
    return new RegExp(`^${body}(/.*)?$`);
  });
  return (path) => res.some((re) => re.test(path));
}

export function projectSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '');
  return slug || 'project';
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

const isProject = (dir: string) => existsSync(join(dir, '.volante-kit', 'config.json')) && existsSync(join(dir, '.git'));

/** Directories with a .volante-kit/config.json, from `dir` down `depth` levels; a project is not entered. */
async function walk(dir: string, depth: number, skip: (path: string) => boolean, out: string[]): Promise<void> {
  if (skip(dir)) return;
  if (isProject(dir)) {
    out.push(dir);
    return;
  }
  if (depth <= 0) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  // Symbolic links are not followed (a loop, or the same repo twice).
  const subdirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name));
  await Promise.all(subdirs.map((e) => walk(join(dir, e.name), depth - 1, skip, out)));
}

/** The worktrees of a main checkout, from .git/worktrees/<name>/gitdir (no git process). */
async function worktreesOf(root: string): Promise<string[]> {
  const base = join(root, '.git', 'worktrees');
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    try {
      const gitFile = (await readFile(join(base, name, 'gitdir'), 'utf8')).trim();
      const dir = dirname(gitFile);
      if (existsSync(gitFile)) out.push(dir);
    } catch {}
  }
  return out;
}

/** The main checkout of a worktree (its .git is a file "gitdir: <main>/.git/worktrees/<name>"), or null. */
export function mainOf(root: string): string | null {
  try {
    const text = readFileSync(join(root, '.git'), 'utf8');
    const gitdir = text.match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    if (!gitdir) return null;
    const full = resolve(root, gitdir);
    const marker = `${['', '.git', 'worktrees', ''].join('/')}`;
    const i = full.lastIndexOf(marker);
    return i === -1 ? null : full.slice(0, i);
  } catch {
    return null;
  }
}

/** The top of the git checkout a path is in, or null. */
export function gitTop(dir: string): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }, (error, stdout) => done(error ? null : stdout.trim() || null));
  });
}

export interface Candidate {
  root: string;
  source: ProjectRef['source'];
  /** The root of the main checkout, for a worktree of one that is listed too. */
  mainRoot: string | null;
}

/**
 * Every project: the explicit ones (the command line, then ui.json `repos`) - shown even without a config.json - and
 * those the scans find, with their worktrees. One entry per real path; the first source wins.
 */
export async function discover(opts: { cli: string[]; file: WorkspaceFile; scan?: ScanRoot[] }): Promise<{ candidates: Candidate[]; errors: string[] }> {
  const errors: string[] = [];
  const skip = excluder(opts.file.exclude);
  const found = new Map<string, Candidate>();
  const add = (root: string, source: Candidate['source']) => {
    const key = real(root);
    if (!found.has(key)) found.set(key, { root: key, source, mainRoot: null });
  };
  for (const [list, source] of [
    [opts.cli, 'cli'],
    [opts.file.repos, 'config'],
  ] as const) {
    for (const path of list) {
      const top = existsSync(path) ? await gitTop(path) : null;
      if (top) add(top, source);
      else errors.push(`${path} is not inside a git repository`);
    }
  }
  for (const scan of [...(opts.scan ?? []), ...opts.file.scan]) {
    if (!existsSync(scan.path)) {
      errors.push(`scan: ${scan.path} does not exist`);
      continue;
    }
    const out: string[] = [];
    await walk(scan.path, scan.depth, skip, out);
    for (const root of out.sort()) add(root, 'scan');
  }
  if (opts.file.worktrees) {
    for (const c of [...found.values()]) {
      if (c.source === 'worktree') continue;
      for (const wt of await worktreesOf(c.root)) if (isProject(wt) && !skip(wt)) add(wt, 'worktree');
    }
  }
  for (const c of found.values()) {
    const main = mainOf(c.root);
    const key = main ? real(main) : null;
    if (key && key !== c.root && found.has(key)) c.mainRoot = key;
  }
  return { candidates: [...found.values()], errors };
}

/** Ids and names that stay the same while the server runs, also when a project with the same name turns up later. */
export class Registry {
  private ids = new Map<string, string>();

  refs(candidates: Candidate[]): ProjectRef[] {
    const taken = new Set(this.ids.values());
    const ordered = [...candidates].sort((a, b) => Number(Boolean(a.mainRoot)) - Number(Boolean(b.mainRoot)) || a.root.localeCompare(b.root));
    const refs: ProjectRef[] = [];
    const nameOf = new Map<string, string>();
    for (const c of ordered) {
      let id = this.ids.get(c.root);
      const mainId = c.mainRoot ? (this.ids.get(c.mainRoot) ?? null) : null;
      if (!id) {
        const base = mainId ? `${mainId}@${projectSlug(basename(c.root))}` : projectSlug(basename(c.root));
        const options = [base, `${projectSlug(basename(dirname(c.root)))}-${base}`];
        id = options.find((o) => !taken.has(o));
        for (let n = 2; !id; n++) if (!taken.has(`${base}-${n}`)) id = `${base}-${n}`;
        this.ids.set(c.root, id);
        taken.add(id);
      }
      const mainName = c.mainRoot ? nameOf.get(c.mainRoot) : undefined;
      const name = mainName ? `${mainName} @ ${basename(c.root)}` : basename(c.root);
      nameOf.set(c.root, name);
      refs.push({ id, name, root: c.root, worktreeOf: mainId, source: c.source, machine: null });
    }
    return refs;
  }
}
