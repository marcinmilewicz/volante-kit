import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { AgentSession, Gate, Project, Queue, QueueCounts, Task, TaskKind, TaskState, TaskStatus, TaskTiming, Verification } from '../shared/types.ts';
import { type KitConfig, type KitQueue, kit } from './kit.ts';
import { type TreeState, ownRemovability, treeState } from './remove.ts';

export interface ProjectContext {
  root: string;
  config: KitConfig | null;
  project: Project;
}

/** Claude Code keeps the transcripts of a directory in ~/.claude/projects/<the path, every other character a dash>. */
export function transcriptsDir(root: string, home = homedir()): string {
  return join(home, '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function loadContext(root: string): ProjectContext {
  const configPath = join(root, '.volante-kit', 'config.json');
  let config: KitConfig | null = null;
  const configErrors: string[] = [];
  if (!existsSync(configPath)) {
    configErrors.push('no .volante-kit/config.json - run `volante-kit init` here; showing queues from docs/specs');
  } else {
    try {
      const loaded = kit.loadProject(configPath);
      configErrors.push(...loaded.errors);
      config = loaded.config;
    } catch (error) {
      configErrors.push(`config.json: ${(error as Error).message}`);
    }
  }
  const lock = readJson(join(root, '.volante-kit', 'kit.lock')) as { kit?: string } | null;
  const gates: Gate[] = [
    ...(config?.verify?.gates ?? []).map((g) => ({ name: g.name, run: g.run, final: false })),
    ...(config?.verify?.final ?? []).map((g) => ({ name: g.name, run: g.run, final: true })),
  ];
  const transcripts = transcriptsDir(root);
  return {
    root,
    config,
    project: {
      root,
      name: basename(root),
      kitVersion: kit.version,
      lockVersion: lock?.kit ?? null,
      configErrors,
      queueRoot: config?.queue?.root ?? 'docs/specs',
      committed: config?.queue?.committed ?? true,
      language: config?.language?.content ?? 'English',
      verifyMode: config?.verify?.mode ?? 'run',
      gates,
      skillsPath: config?.paths?.skills ?? '.claude/skills',
      transcripts: existsSync(transcripts) ? transcripts : null,
      opencode: null,
    },
  };
}

/** Queue directories: every directory under queue.root holding a state.yaml (or an older state.md to migrate). */
export function queueDirs(ctx: ProjectContext): string[] {
  const base = join(ctx.root, ctx.project.queueRoot);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(base, entry.name))
    .filter((dir) => ['state.yaml', 'state.md', 'stan.md'].some((file) => existsSync(join(dir, file))))
    .sort();
}

const AGENT = new Set(['task', 'fix']);

function stateOf(task: { kind: string; status: string }, depsDone: boolean, running: boolean): TaskState {
  if (task.status === 'done') return 'done';
  if (task.status === 'blocked') return 'blocked';
  if (task.status === 'uncommitted') return 'uncommitted';
  if (!AGENT.has(task.kind)) return 'waiting';
  if (task.status === 'waiting') return 'waiting';
  if (running) return 'running';
  return depsDone ? 'ready' : 'later';
}

function verificationOf(doc: Record<string, unknown> | null): Verification | null {
  const v = doc?.verification as Record<string, unknown> | undefined;
  if (!v || typeof v !== 'object') return null;
  const text = (x: unknown) => (x === null || x === undefined ? null : String(x));
  const failed = Array.isArray(v.failed) ? v.failed.map(String) : v.failed ? [String(v.failed)] : [];
  return { status: v.status === 'green' ? 'green' : 'red', commit: text(v.commit), date: text(v.date), failed, since: text(v.since) };
}

/** Tasks that live sessions work on right now, as "<queue>/<id>" (and "*\/<id>" when the queue is unknown). */
export function runningKeys(sessions: AgentSession[]): Set<string> {
  const keys = new Set<string>();
  for (const s of sessions) {
    if (!s.active || !s.task) continue;
    keys.add(`${s.queue ?? '*'}/${s.task}`);
  }
  return keys;
}

/** The timing of a task (by queue name and the task's id and commit), or null. */
export type TimingOf = (queue: string, id: string, commit: string | null) => TaskTiming | null;

/** Lint and verification of a queue only change with its files or HEAD: cached under that key. */
export type CheckCache = Map<string, { key: string; lint: { errors: string[]; warnings: string[] }; pending: Queue['pending']; tree?: TreeState }>;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** The state.yaml times of every queue under one root, computed once per build (not once per queue). */
const siblingKeys = new WeakMap<Map<string, KitQueue>, string>();

function siblingsKey(dir: string, all: Map<string, KitQueue>): string {
  let key = siblingKeys.get(all);
  if (key === undefined) {
    key = readdirSync(join(dir, '..')).sort().map((d) => mtimeOf(join(dir, '..', d, 'state.yaml'))).join(',');
    siblingKeys.set(all, key);
  }
  return key;
}

function checkKey(dir: string, head: string | null, all: Map<string, KitQueue>): string {
  const files = existsSync(dir) ? readdirSync(dir).sort().map((f) => `${f}:${mtimeOf(join(dir, f))}`) : [];
  // Cross-queue dependencies: a sibling's state.yaml can change the lint result too.
  return [head, ...files, siblingsKey(dir, all)].join('|');
}

export function buildQueue(
  ctx: ProjectContext,
  dir: string,
  running: Set<string>,
  all: Map<string, KitQueue>,
  timingOf: TimingOf = () => null,
  cache?: CheckCache,
  head: string | null = null,
  /** The git state of a queue directory (relative to the root); a hub passes one batch lookup for all queues. */
  trees?: (dir: string) => TreeState,
): Queue {
  const raw = all.get(dir) ?? kit.readQueue(dir);
  const name = basename(dir);
  const crossDeps = ctx.config?.queue?.cross_deps ?? false;
  const key = cache ? checkKey(dir, head, all) : '';
  const hit = cache?.get(dir);
  const checks: { key: string; lint: { errors: string[]; warnings: string[] }; pending: Queue['pending']; tree?: TreeState } =
    hit && hit.key === key
      ? hit
      : {
          key,
          lint: raw.error ? { errors: [raw.error], warnings: [] } : kit.lintQueue(dir, { crossDeps }),
          pending: raw.error ? { pending: false, tasks: [], reason: raw.error } : kit.pendingVerification(raw),
        };
  cache?.set(dir, checks);
  const lint = checks.lint;
  const byId = new Map(raw.tasks.map((t) => [t.id, t]));
  const statusOf = (dep: string) => {
    if (!dep.includes('/')) return byId.get(dep)?.status;
    const [queue, id] = dep.split('/');
    return all.get(join(dir, '..', queue ?? ''))?.tasks.find((t) => t.id === id)?.status;
  };
  const pending = checks.pending;
  const pendingIds = new Set(pending.tasks);
  const verification = verificationOf(raw.doc);
  const unblocks = new Map<string, string[]>();
  for (const t of raw.tasks) for (const dep of t.depends_on) unblocks.set(dep, [...(unblocks.get(dep) ?? []), t.id]);

  const tasks: Task[] = raw.tasks.map((t) => {
    const blockedBy = t.depends_on.filter((dep) => statusOf(dep) !== 'done');
    const timing = timingOf(name, t.id, t.commit);
    const isRunning = t.status === 'todo' && (running.has(`${name}/${t.id}`) || running.has(`*/${t.id}`) || Boolean(timing?.runningSince));
    const state = stateOf(t, blockedBy.length === 0, isRunning);
    const agentDone = AGENT.has(t.kind) && t.status === 'done' && Boolean(t.commit);
    const verified = agentDone ? !pendingIds.has(t.id) && verification?.status === 'green' : null;
    return {
      id: t.id,
      title: t.title,
      kind: t.kind as TaskKind,
      spec: t.spec,
      depends_on: t.depends_on,
      status: t.status as TaskStatus,
      date: t.date,
      commit: t.commit,
      gates: t.gates,
      read: t.read,
      scope: t.scope,
      done_when: t.done_when,
      note: t.note,
      state,
      verified,
      blockedBy,
      unblocks: unblocks.get(t.id) ?? [],
      timing,
    };
  });
  const timed = tasks.filter((t) => t.timing);
  const time = {
    seconds: timed.reduce((sum, t) => sum + (t.timing?.seconds ?? 0), 0),
    tasks: timed.length,
    estimated: timed.filter((t) => t.timing?.source === 'commits').length,
  };
  const counts: QueueCounts = { total: tasks.length, done: 0, ready: 0, later: 0, waiting: 0, blocked: 0, uncommitted: 0, running: 0 };
  for (const t of tasks) counts[t.state] += 1;
  const next = raw.error ? null : kit.nextTask(raw);
  const nextFix = raw.error ? null : kit.nextTask(raw, { kind: 'fix' });
  let updated: string | null = null;
  try {
    updated = statSync(raw.path).mtime.toISOString();
  } catch {}
  const specs = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d+-[^/]*\.md$/.test(f)).sort() : [];
  // git is asked about the directory (may it be removed?) once per change of its files or HEAD.
  if (!checks.tree) checks.tree = (trees ?? ((d: string) => treeState(ctx.root, d)))(relative(ctx.root, dir));
  const queue = {
    name,
    dir: relative(ctx.root, dir),
    error: raw.error,
    tasks,
    counts,
    next: next?.id ?? null,
    nextFix: nextFix?.id ?? null,
    verification,
    pending,
    lint: { errors: lint.errors, warnings: lint.warnings },
    specs,
    time,
    updated,
  };
  return { ...queue, removable: ownRemovability(queue, checks.tree ?? null, ctx.project) };
}

/** Parsed queues by directory, kept while their state.yaml is unchanged (a hub rebuilds every few seconds). */
export type QueueCache = Map<string, { key: string; queue: KitQueue }>;

function fileKey(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}

export function readAllQueues(dirs: string[], cache?: QueueCache): Map<string, KitQueue> {
  const all = new Map<string, KitQueue>();
  for (const dir of dirs) {
    const key = cache ? `${fileKey(join(dir, kit.stateFile))}|${mtimeOf(dir)}` : '';
    const hit = cache?.get(dir);
    const queue = hit && hit.key === key ? hit.queue : kit.readQueue(dir);
    cache?.set(dir, { key, queue });
    all.set(dir, queue);
  }
  if (cache) for (const dir of cache.keys()) if (!all.has(dir)) cache.delete(dir);
  return all;
}

const SPEC_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;

/** A spec of a queue, by file name only (no path parts), or null. */
export function readSpec(ctx: ProjectContext, queue: string, file: string): string | null {
  if (!SPEC_FILE.test(file) || !/^[A-Za-z0-9._-]+$/.test(queue) || queue.startsWith('.')) return null;
  const dir = queueDirs(ctx).find((d) => basename(d) === queue);
  if (!dir) return null;
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}
