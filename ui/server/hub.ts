// The dashboard state: polls the repo once a second (state.yaml files, git HEAD, Claude Code transcripts, the opencode
// database, log directories),
// rebuilds the snapshot when something changed, and turns every change into log events for the live log.
import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AgentSession, Commit, GitInfo, LogEvent, Queue, ServerMessage, Snapshot } from '../shared/types.ts';
import { Notifier, type Send, desktopSender, needsYou } from './attention.ts';
import { DiskCache } from './cache.ts';
import { projectSlug } from './registry.ts';
import { diffQueues, diffRuns } from './diff.ts';
import { type CommitTimes, HeadReader, commitTimes, gitInfoAsync, isAncestor, recentCommits } from './git.ts';
import { type CheckCache, type ProjectContext, type QueueCache, buildQueue, loadContext, queueDirs, readAllQueues, runningKeys } from './project.ts';
import { type Closed, closeTask } from './close.ts';
import { type Removed, defaultTrash, removability, removeQueue, treeStates } from './remove.ts';
import { runDirs } from './runs.ts';
import { OpencodeSource, OpencodeWatcher, opencodeDb } from './opencode.ts';
import { type NewEvent, SessionWatcher } from './sessions.ts';
import { type RunEntry, TaskTimer, commitTiming, timingsByTask } from './timing.ts';

const LOG_LIMIT = 5000;
const FULL_REBUILD_TICKS = 5;
/** A project counts as hot (polled every second) this long after its last change or agent activity. */
const HOT_MS = 2 * 60 * 1000;

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export interface HubOptions {
  intervalMs?: number;
  tmpBase?: string;
  home?: string;
  /** Desktop notifications when a task starts waiting for the user: true (default) = this machine's notifier. */
  notify?: boolean | { via: string; send: Send };
  /** Batch window of notifications, ms. */
  notifyQuietMs?: number;
  /** Where a removed queue outside git goes (default: the system trash). */
  trash?: string | null;
  /** The opencode database (default: ~/.local/share/opencode/opencode.db); null = do not read opencode sessions. */
  opencode?: string | null;
  /** In a workspace: the project id (default: from the directory name) and display name. */
  id?: string;
  name?: string;
  /** In a workspace: one sequence for the events of every project, one notifier, one opencode connection. */
  seq?: () => number;
  notifier?: Notifier;
  opencodeSource?: OpencodeSource;
  /** Where results that survive a restart are kept (cache.ts); null/undefined = memory only. */
  cacheDir?: string | null;
}

export class Hub {
  readonly root: string;
  readonly id: string;
  /** When the queues, git or an agent of this project last changed (ms). */
  private lastActivity = Date.now();
  private ownNotifier: boolean;
  private ctx: ProjectContext;
  private watcher: SessionWatcher;
  private opencode: OpencodeWatcher;
  private opencodePath: string | null;
  private taskTimer: TaskTimer;
  private times: { head: string | null; times: CommitTimes } | null = null;
  private checks: CheckCache = new Map();
  private savedChecks: DiskCache<CheckCache extends Map<string, infer V> ? V : never>;
  private savedRuns: DiskCache<RunEntry>;
  private checksKey = '';
  private parsed: QueueCache = new Map();
  private git: GitInfo | null = null;
  private gitBusy = false;
  private heads: HeadReader;
  private commits: { head: string | null; list: Commit[] } | null = null;
  private options: HubOptions;
  private log: LogEvent[] = [];
  private seq = 0;
  private listeners = new Set<(message: ServerMessage) => void>();
  private timer: NodeJS.Timeout | null = null;
  private signature = '';
  private ticks = 0;
  private lastHead: string | null = null;
  private lastBranch: string | null = null;
  private configMtime = 0;
  private notifier: Notifier;
  private notifyVia: string | null;
  snapshot: Snapshot;

  constructor(root: string, options: HubOptions = {}) {
    this.root = root;
    this.id = options.id ?? projectSlug(basename(root));
    this.options = options;
    this.ctx = loadContext(root);
    if (options.name) this.ctx.project.name = options.name;
    this.ownNotifier = !options.notifier;
    if (options.notifier) {
      this.notifier = options.notifier;
      this.notifyVia = options.notifier.via;
    } else {
      const desktop = options.notify === false ? null : typeof options.notify === 'object' ? options.notify : desktopSender();
      this.notifyVia = desktop?.via ?? null;
      this.notifier = new Notifier(desktop?.send ?? null, options.notifyQuietMs, desktop?.via ?? null);
    }
    this.heads = new HeadReader(root);
    this.configMtime = mtime(join(root, '.volante-kit', 'config.json'));
    this.watcher = new SessionWatcher(this.ctx.project.transcripts, root);
    this.opencodePath = options.opencodeSource ? options.opencodeSource.path : options.opencode === undefined ? opencodeDb() : options.opencode;
    this.opencode = new OpencodeWatcher(options.opencodeSource ?? this.opencodePath, root);
    const cacheDir = options.cacheDir ?? null;
    this.savedRuns = new DiskCache<RunEntry>(cacheDir, 'runs', this.ctx.project.transcripts ?? root);
    this.taskTimer = new TaskTimer(this.ctx.project.transcripts, this.savedRuns);
    // Lint and verification of each queue as of the last run: still right for every queue whose key (HEAD and the
    // mtimes of its files) did not change meanwhile - the first build then asks git and the kit only about the rest.
    this.savedChecks = new DiskCache(cacheDir, 'checks', root);
    for (const dir of queueDirs(this.ctx)) {
      const saved = this.savedChecks.get(dir);
      if (saved) this.checks.set(dir, saved);
    }
    this.syncWatcher();
    this.refreshGit();
    // the end of recent transcripts: what happened just before the start
    const backfill = this.pollAgents();
    this.snapshot = this.build();
    this.lastHead = this.snapshot.git.head;
    this.lastBranch = this.snapshot.git.branch;
    this.signature = this.signatureOf();
    this.push([
      ...backfill,
      { time: new Date().toISOString(), source: 'system', level: 'info', scope: null, task: null, text: `watching ${root} (${this.snapshot.queues.length} queues)` },
    ]);
  }

  private syncWatcher() {
    const queues = queueDirs(this.ctx).map((d) => basename(d));
    for (const w of [this.watcher, this.opencode]) {
      w.queueRoot = this.ctx.project.queueRoot;
      w.queues = queues;
    }
  }

  private pollAgents(): NewEvent[] {
    return [...this.watcher.poll(), ...this.opencode.poll()].sort((a, b) => a.time.localeCompare(b.time));
  }

  /** Claude Code and opencode sessions together, the most recent first. */
  private sessions(): AgentSession[] {
    return [...this.watcher.sessions(), ...this.opencode.sessions()].sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 30);
  }

  /** The dashboard's address, for notifications that open the task when clicked (terminal-notifier). */
  setUrl(url: string) {
    this.notifier.url = url.replace(/\/$/, '');
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? 1000);
    this.timer.unref?.();
  }

  /** Polled every second while hot: an agent works here, or something changed in the last minutes. */
  hot(now = Date.now()): boolean {
    return now - this.lastActivity < HOT_MS || this.snapshot.sessions.some((s) => s.active);
  }

  stop() {
    if (this.ownNotifier) this.notifier.flush();
    this.savedChecks.flush();
    this.savedRuns.flush();
    this.opencode.close();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  subscribe(listener: (message: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(after = 0, limit = LOG_LIMIT): LogEvent[] {
    return this.log.filter((e) => e.seq > after).slice(-limit);
  }

  private push(events: NewEvent[]) {
    if (!events.length) return;
    const next = this.options.seq ?? (() => ++this.seq);
    const stamped = events.map((e) => ({ ...e, project: this.id, seq: next() }));
    this.log.push(...stamped);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    this.broadcast({ type: 'log', events: stamped });
  }

  private broadcast(message: ServerMessage) {
    for (const listener of this.listeners) listener(message);
  }

  private build(): Snapshot {
    const dirs = queueDirs(this.ctx);
    const all = readAllQueues(dirs, this.parsed);
    const sessions = this.sessions();
    const running = runningKeys(sessions);
    const names = dirs.map((d) => basename(d));
    const timings = timingsByTask([...this.taskTimer.runs(), ...this.opencode.runs()], names);
    const { head: headNow, branch } = this.heads.read();
    if (this.times?.head !== headNow) this.times = { head: headNow, times: commitTimes(this.root) };
    const times = this.times.times;
    const timingOf = (queue: string, id: string, commit: string | null) => {
      const agent = timings.get(`${queue}/${id}`);
      if (agent) return agent;
      const c = commit ? times.lookup(commit) : null;
      return c ? commitTiming(c.time, c.parentTime) : null;
    };
    const trees = treeStates(this.root, this.ctx.project.queueRoot);
    const built: Queue[] = dirs.map((dir) => buildQueue(this.ctx, dir, running, all, timingOf, this.checks, headNow, trees));
    const queues = built.map((q) => ({ ...q, removable: removability(q, built, sessions) }));
    const checksKey = dirs.map((d) => this.checks.get(d)?.key ?? '').join('\n');
    if (checksKey !== this.checksKey) {
      this.checksKey = checksKey;
      this.savedChecks.replace(Object.fromEntries(dirs.flatMap((d) => (this.checks.has(d) ? [[d, this.checks.get(d)!]] : []))));
    }
    if (this.commits?.head !== headNow) this.commits = { head: headNow, list: recentCommits(this.root, 80) };
    const commits = this.commits.list.map((c) => ({ ...c, tasks: [] as string[] }));
    const owners = new Map<string, string[]>();
    for (const q of queues) for (const t of q.tasks) if (t.commit) owners.set(t.commit, [...(owners.get(t.commit) ?? []), `${q.name}/${t.id}`]);
    for (const c of commits) {
      for (const [hash, tasks] of owners) if (c.hash.startsWith(hash)) c.tasks.push(...tasks);
    }
    return {
      project: { ...this.ctx.project, opencode: this.opencode.available ? this.opencodePath : null },
      // `git status` runs in the background (refreshGit), also the first time: a big repo takes a while to answer.
      git: { ...(this.git ?? { branch, head: headNow, dirty: [], ahead: null, behind: null, upstream: null }), head: headNow, branch },
      queues,
      sessions,
      commits,
      // By the directory name, as the gate runner names its logs (the display name may say "repo @ worktree").
      runs: runDirs(basename(this.root), queues.map((q) => q.name), this.options.tmpBase, this.root),
      notify: this.notifyVia,
      generated: new Date().toISOString(),
    };
  }

  private signatureOf(): string {
    const dirs = queueDirs(this.ctx);
    const files = dirs.map((d) => `${d}:${mtime(join(d, 'state.yaml'))}:${mtime(d)}`);
    const sessions = this.sessions().map((s) => `${s.id}:${s.active}:${s.task}`);
    const { head, branch } = this.heads.read();
    return [head, branch, JSON.stringify(this.git), ...files, ...sessions].join('|');
  }

  tick() {
    try {
      const configMtime = mtime(join(this.root, '.volante-kit', 'config.json'));
      if (configMtime !== this.configMtime) {
        this.configMtime = configMtime;
        this.ctx = loadContext(this.root);
        if (this.options.name) this.ctx.project.name = this.options.name;
        this.syncWatcher();
        this.push([{ time: new Date().toISOString(), source: 'system', level: 'info', scope: null, task: null, text: 'config.json changed - reloaded' }]);
      }
      if (this.ticks % 10 === 0) this.syncWatcher();
      if (this.ticks % FULL_REBUILD_TICKS === 0) this.refreshGit();
      this.ticks += 1;
      const agentEvents = this.pollAgents();
      const signature = this.signatureOf();
      const changed = signature !== this.signature;
      if (changed || agentEvents.length) this.lastActivity = Date.now();
      if (!changed && this.ticks % FULL_REBUILD_TICKS !== 0) {
        this.push(agentEvents);
        return;
      }
      this.signature = signature;
      const before = this.snapshot;
      const after = this.build();
      const events: NewEvent[] = [...this.gitEvents(after), ...diffQueues(before.queues, after.queues), ...diffRuns(before.runs, after.runs)];
      this.push([...agentEvents, ...events]);
      const attention = needsYou(before.queues, after.queues, { id: this.id, name: this.ctx.project.name });
      if (attention.length) {
        this.broadcast({ type: 'attention', items: attention });
        this.notifier.add(attention);
      }
      const strip = (s: Snapshot) => JSON.stringify({ ...s, generated: '' });
      if (strip(before) !== strip(after) || this.sessionsDiffer(before, after)) {
        this.snapshot = after;
        this.broadcast({ type: 'snapshot', project: this.id, snapshot: after });
      }
    } catch (error) {
      this.push([{ time: new Date().toISOString(), source: 'system', level: 'error', scope: null, task: null, text: `dashboard error: ${(error as Error).message}` }]);
    }
  }

  /**
   * Removes a finished queue (see remove.ts). Everything is checked again on a fresh snapshot first: the icon the
   * user clicked may be minutes old.
   */
  async removeQueue(name: string, opts: { unfinished?: boolean } = {}): Promise<Removed> {
    this.checks.delete(join(this.root, this.ctx.project.queueRoot, name));
    const fresh = this.build();
    const queue = fresh.queues.find((q) => q.name === name);
    if (!queue) throw new Error(`no queue ${name}`);
    if (!queue.removable.ok) throw new Error(`${name} cannot be removed: ${queue.removable.reason}`);
    if (!queue.removable.finished && !opts.unfinished) throw new Error(`${name} is not finished (${queue.removable.reason}) - removing it needs the confirmation for an unfinished queue`);
    const trash = this.options.trash === undefined ? defaultTrash() : this.options.trash;
    const removed = await removeQueue(this.root, queue, { docsScope: this.ctx.config?.commit?.docs_scope ?? 'docs(<queue>)', trash });
    const where = removed.commit ? `commit ${removed.commit}` : `moved to ${removed.trashed}`;
    const tasks = queue.removable.finished ? `${queue.counts.total} tasks` : `unfinished: ${queue.counts.done} of ${queue.counts.total} tasks done`;
    this.push([{ time: new Date().toISOString(), source: 'queue', level: 'success', scope: name, task: null, text: `queue ${name} removed (${tasks}, ${removed.files} files) - ${where}` }]);
    this.tick();
    return removed;
  }

  /** Closes a waiting user task (see close.ts) and logs it. */
  async closeTask(name: string, id: string, opts: { outcome?: string } = {}): Promise<Closed> {
    const queue = this.snapshot.queues.find((q) => q.name === name) ?? this.build().queues.find((q) => q.name === name);
    if (!queue) throw new Error(`no queue ${name}`);
    const closed = await closeTask(this.root, queue.dir, name, id, { outcome: opts.outcome, docsScope: this.ctx.config?.commit?.docs_scope ?? 'docs(<queue>)' });
    const where = closed.commit ? `commit ${closed.commit}` : `not committed: ${closed.why}`;
    this.push([{ time: new Date().toISOString(), source: 'queue', level: 'success', scope: name, task: id, text: `${id} closed in the dashboard - ${where}` }]);
    this.tick();
    return closed;
  }

  /** `git status` and the upstream counts in the background; a change shows up with the next rebuild. */
  private refreshGit() {
    if (this.gitBusy) return;
    this.gitBusy = true;
    gitInfoAsync(this.root)
      .then((info) => {
        this.git = info;
      })
      .finally(() => {
        this.gitBusy = false;
      });
  }

  private sessionsDiffer(a: Snapshot, b: Snapshot) {
    return JSON.stringify(a.sessions) !== JSON.stringify(b.sessions);
  }

  private gitEvents(after: Snapshot): NewEvent[] {
    const events: NewEvent[] = [];
    const time = new Date().toISOString();
    if (after.git.branch !== this.lastBranch) {
      events.push({ time, source: 'git', level: 'info', scope: null, task: null, text: `branch ${this.lastBranch ?? '(detached)'} → ${after.git.branch ?? '(detached)'}` });
      this.lastBranch = after.git.branch;
    }
    const now = after.git.head;
    if (now && now !== this.lastHead) {
      if (this.lastHead && isAncestor(this.root, this.lastHead, now)) {
        const commits = recentCommits(this.root, 30, `${this.lastHead}..${now}`).reverse();
        for (const c of commits) {
          const tasks = after.commits.find((x) => x.hash === c.hash)?.tasks ?? [];
          events.push({ time: c.date || time, source: 'git', level: 'success', scope: tasks[0]?.split('/')[0] ?? null, task: tasks[0]?.split('/')[1] ?? null, text: `commit ${c.short} ${c.subject}` });
        }
      } else {
        events.push({ time, source: 'git', level: 'warn', scope: null, task: null, text: `HEAD moved to ${now.slice(0, 9)} (checkout, reset or rebase)` });
      }
      this.lastHead = now;
    }
    return events;
  }
}
