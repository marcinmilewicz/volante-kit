// One dashboard over many projects. Every project keeps its own Hub (queues, git, agents of one checkout); the
// workspace finds the projects (registry.ts), loads them one at a time so the server answers from the first moment,
// drives all hubs from one timer and fans their messages out.
//
// Cost stays flat as projects are added:
// - a hub is polled every second only while it is hot (an agent works there, or something changed in the last
//   minutes); a quiet one every COLD_EVERY seconds, the quiet ones spread over different seconds;
// - one opencode connection and one session query for all projects (OpencodeSource), one listing of the temp dir;
// - the views over all projects stream a small ProjectSummary per project; the full snapshot (every task of every
//   queue, 500 KB in a big repo) goes only to a client looking at that project (app.ts).
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import type { LogEvent, ProjectRef, ProjectSummary, ServerMessage, Snapshot, WaitingItem, WorkspaceInfo } from '../shared/types.ts';
import { summarize, waitingOf } from '../shared/summary.ts';
import { Notifier, desktopSender } from './attention.ts';
import { Hub, type HubOptions } from './hub.ts';
import { OpencodeSource, opencodeDb } from './opencode.ts';
import { type Candidate, type RemoteConfig, type ScanRoot, Registry, configPath, discover, readWorkspaceFile } from './registry.ts';
import { Remote } from './remotes.ts';

/** A quiet project is polled every this many ticks. */
const COLD_EVERY = 3;
const RESCAN_MS = 30_000;
const OWN_LOG_LIMIT = 500;

export interface WorkspaceOptions extends Omit<HubOptions, 'id' | 'name' | 'seq' | 'notifier' | 'opencodeSource'> {
  /** Repos named on the command line (always shown, a config.json or not). */
  repos?: string[];
  /** Directories to scan given on the command line, on top of ui.json. */
  scan?: ScanRoot[];
  /** The workspace file; undefined = ~/.config/volante-kit/ui.json, null = none. */
  configFile?: string | null;
  /** The project to open first (the repo the dashboard was started in). */
  start?: string | null;
  rescanMs?: number;
}

interface Entry {
  ref: ProjectRef;
  hub: Hub | null;
  summary: ProjectSummary;
  /** The JSON of the last summary sent, to send only changes. */
  sent: string;
  waiting: WaitingItem[];
  sentWaiting: string;
  unsubscribe: (() => void) | null;
}

function loadingSummary(ref: ProjectRef): ProjectSummary {
  return {
    id: ref.id,
    state: 'loading',
    name: ref.name,
    root: ref.root,
    branch: null,
    totals: { queues: 0, total: 0, done: 0, ready: 0, waiting: 0, stuck: 0, running: 0, red: 0 },
    sessions: [],
    running: [],
    attention: [],
    skillsPath: '.claude/skills',
    updated: null,
  };
}

export class Workspace {
  readonly instance = randomBytes(6).toString('hex');
  private options: WorkspaceOptions;
  private registry = new Registry();
  private entries = new Map<string, Entry>();
  /** Other machines' dashboards (ui.json `remotes`), by name. */
  private remotes = new Map<string, Remote>();
  private configFile: string | null;
  private configErrors: string[] = [];
  private seq = 0;
  private log: LogEvent[] = [];
  private notifier: Notifier;
  private opencode: OpencodeSource;
  private listeners = new Set<(message: ServerMessage) => void>();
  private timer: NodeJS.Timeout | null = null;
  private rescanTimer: NodeJS.Timeout | null = null;
  private ticks = 0;
  private loading: Promise<void> = Promise.resolve();
  private scanning: Promise<void> = Promise.resolve();
  private stopped = false;
  private started = false;
  private startRoot: string | null;
  /** Resolves once the first scan is done and every project found by it is loaded. */
  readonly ready: Promise<void>;

  constructor(options: WorkspaceOptions = {}) {
    this.options = options;
    this.configFile = options.configFile === undefined ? configPath() : options.configFile;
    this.startRoot = options.start ?? null;
    const desktop = options.notify === false ? null : typeof options.notify === 'object' ? options.notify : desktopSender();
    this.notifier = new Notifier(desktop?.send ?? null, options.notifyQuietMs, desktop?.via ?? null);
    this.opencode = new OpencodeSource(options.opencode === undefined ? opencodeDb(options.home ?? homedir()) : options.opencode);
    this.ready = this.rescan().then(() => this.loading);
  }

  start() {
    if (this.timer) return;
    this.started = true;
    for (const r of this.remotes.values()) r.start();
    this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? 1000);
    this.timer.unref?.();
    this.rescanTimer = setInterval(() => void this.rescan(), this.options.rescanMs ?? RESCAN_MS);
    this.rescanTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    this.timer = null;
    this.rescanTimer = null;
    for (const e of this.entries.values()) this.drop(e);
    for (const r of this.remotes.values()) r.stop();
    this.notifier.flush();
    this.opencode.close();
  }

  setUrl(url: string) {
    this.notifier.url = url.replace(/\/$/, '');
  }

  get notify(): string | null {
    return this.notifier.via;
  }

  info(): WorkspaceInfo {
    const home = this.startRoot ? ([...this.entries.values()].find((e) => e.ref.root === this.startRoot)?.ref.id ?? null) : null;
    return {
      instance: this.instance,
      projects: this.projects(),
      home,
      config: { path: this.configFile, errors: this.configErrors },
      notify: this.notifier.via,
      remotes: [...this.remotes.values()].map((r) => r.status()),
    };
  }

  /** This machine's projects, then those of each remote. */
  projects(): ProjectRef[] {
    return [...[...this.entries.values()].map((e) => e.ref), ...[...this.remotes.values()].flatMap((r) => r.projects())];
  }

  summaries(): ProjectSummary[] {
    return [...[...this.entries.values()].map((e) => e.summary), ...[...this.remotes.values()].flatMap((r) => r.projectSummaries())];
  }

  /** Waiting and stopped tasks of every project that has any. */
  waiting(): { project: string; items: WaitingItem[] }[] {
    const local = [...this.entries.values()].filter((e) => e.waiting.length).map((e) => ({ project: e.ref.id, items: e.waiting }));
    return [...local, ...[...this.remotes.values()].flatMap((r) => r.waitingLists())];
  }

  hub(id: string): Hub | null {
    return this.entries.get(id)?.hub ?? null;
  }

  /** The remote dashboard a project id belongs to, or null for a project of this machine. */
  remoteOf(id: string): Remote | null {
    for (const r of this.remotes.values()) if (r.remoteId(id) !== null) return r;
    return null;
  }

  snapshot(id: string): Snapshot | null {
    return this.hub(id)?.snapshot ?? this.remoteOf(id)?.snapshot(id) ?? null;
  }

  /** A client looks at a project: for a remote one its snapshot is followed until the returned release. */
  focus(id: string): () => void {
    const remote = this.remoteOf(id);
    return remote?.has(id) ? remote.focus(id) : () => {};
  }

  subscribe(listener: (message: ServerMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(message: ServerMessage) {
    for (const listener of this.listeners) listener(message);
  }

  /** Events of every project (and the workspace's own) after `after`, in order, at most `limit`. */
  events(after = 0, limit = 5000): LogEvent[] {
    const all: LogEvent[] = this.log.filter((e) => e.seq > after);
    for (const e of this.entries.values()) if (e.hub) all.push(...e.hub.events(after));
    for (const r of this.remotes.values()) all.push(...r.events(after));
    return all.sort((a, b) => a.seq - b.seq).slice(-limit);
  }

  private system(text: string, level: LogEvent['level'] = 'info') {
    const event: LogEvent = { seq: ++this.seq, project: null, time: new Date().toISOString(), source: 'system', level, scope: null, task: null, text };
    this.log.push(event);
    if (this.log.length > OWN_LOG_LIMIT) this.log.splice(0, this.log.length - OWN_LOG_LIMIT);
    this.broadcast({ type: 'log', events: [event] });
  }

  /** A project named while the server runs (`volante-kit-ui` started in another repo); kept until the server stops. */
  async add(root: string): Promise<ProjectRef> {
    const known = [...this.entries.values()].find((e) => e.ref.root === root);
    if (known) return known.ref;
    if (!this.options.repos?.includes(root)) this.options.repos = [...(this.options.repos ?? []), root];
    await this.rescan();
    const added = [...this.entries.values()].find((e) => e.ref.root === root);
    if (!added) throw new Error(`${root} could not be added`);
    return added.ref;
  }

  /** Finds the projects again: adds new ones (loaded in the background), drops the ones that are gone. */
  rescan(): Promise<void> {
    // One scan at a time; a request during a scan waits for a fresh one after it.
    const run = async () => {
      const { file, errors: fileErrors } = readWorkspaceFile(this.configFile);
      const { candidates, errors } = await discover({ cli: this.options.repos ?? [], file, scan: this.options.scan });
      if (this.stopped) return;
      const problems = [...fileErrors, ...errors];
      if (problems.join('\n') !== this.configErrors.join('\n')) {
        for (const p of problems.filter((p) => !this.configErrors.includes(p))) this.system(p, 'warn');
        this.configErrors = problems;
      }
      this.applyRemotes(file.remotes);
      this.apply(candidates);
    };
    const next = this.scanning.then(run, run);
    this.scanning = next.catch(() => {});
    return next;
  }

  private apply(candidates: Candidate[]) {
    const refs = this.registry.refs(candidates);
    const ids = new Set(refs.map((r) => r.id));
    let changed = false;
    for (const [id, e] of this.entries) {
      if (ids.has(id)) continue;
      this.drop(e);
      this.entries.delete(id);
      this.system(`${e.ref.name}: no longer found (${e.ref.root}) - not watched any more`);
      changed = true;
    }
    for (const ref of refs) {
      const known = this.entries.get(ref.id);
      if (known) {
        if (known.ref.name !== ref.name || known.ref.worktreeOf !== ref.worktreeOf) {
          known.ref = ref;
          changed = true;
        }
        continue;
      }
      const entry: Entry = { ref, hub: null, summary: loadingSummary(ref), sent: '', waiting: [], sentWaiting: '[]', unsubscribe: null };
      this.entries.set(ref.id, entry);
      changed = true;
      // Loaded one after another, each in its own turn of the event loop: the first read of a big repo takes
      // a moment, and the server keeps answering (and showing the projects already read) meanwhile.
      this.loading = this.loading.then(() => new Promise<void>((done) => setImmediate(() => {
        if (!this.stopped && this.entries.get(ref.id) === entry) this.load(entry);
        done();
      })));
    }
    this.opencode.roots = refs.map((r) => r.root);
    // Projects in a stable order: the start project first, then by name, a worktree after its main checkout.
    const order = [...this.entries.values()].sort((a, b) => this.rank(a.ref).localeCompare(this.rank(b.ref)));
    this.entries = new Map(order.map((e) => [e.ref.id, e]));
    if (changed) this.broadcast({ type: 'workspace', workspace: this.info() });
  }

  /** The remotes of ui.json: new ones connect, removed ones stop, one with a new url starts over. */
  private applyRemotes(configs: RemoteConfig[]) {
    let changed = false;
    for (const [name, r] of this.remotes) {
      if (configs.some((c) => c.name === name && c.url === r.url)) continue;
      r.stop();
      this.remotes.delete(name);
      changed = true;
    }
    for (const config of configs) {
      if (this.remotes.has(config.name)) continue;
      const remote = new Remote(config, {
        seq: () => ++this.seq,
        emit: (message) => this.broadcast(message),
        changed: () => this.broadcast({ type: 'workspace', workspace: this.info() }),
        cacheDir: this.options.cacheDir ?? null,
      });
      this.remotes.set(config.name, remote);
      if (this.started) remote.start();
      changed = true;
    }
    if (changed) this.broadcast({ type: 'workspace', workspace: this.info() });
  }

  private rank(ref: ProjectRef): string {
    const main = ref.worktreeOf ? (this.entries.get(ref.worktreeOf)?.ref ?? ref) : ref;
    const first = main.root === this.startRoot ? '0' : '1';
    return `${first}\0${main.name.toLowerCase()}\0${ref.worktreeOf ? '1' : '0'}\0${ref.name.toLowerCase()}`;
  }

  private load(entry: Entry) {
    const { ref } = entry;
    try {
      const hub = new Hub(ref.root, {
        ...this.options,
        id: ref.id,
        name: ref.name,
        seq: () => ++this.seq,
        notifier: this.notifier,
        opencodeSource: this.opencode,
      });
      entry.hub = hub;
      entry.unsubscribe = hub.subscribe((message) => this.fromHub(entry, message));
      this.updateSummary(entry, hub.snapshot);
      // What the hub read before anyone listened: the end of recent transcripts, "watching ...".
      this.broadcast({ type: 'log', events: hub.events(0) });
    } catch (error) {
      this.system(`${ref.name}: cannot be read - ${(error as Error).message}`, 'error');
    }
  }

  private drop(e: Entry) {
    e.unsubscribe?.();
    e.hub?.stop();
    e.hub = null;
  }

  private fromHub(entry: Entry, message: ServerMessage) {
    if (message.type === 'snapshot') this.updateSummary(entry, message.snapshot);
    this.broadcast(message);
  }

  private updateSummary(entry: Entry, snapshot: Snapshot) {
    const waiting = waitingOf(snapshot);
    const waitingJson = JSON.stringify(waiting);
    if (waitingJson !== entry.sentWaiting) {
      entry.waiting = waiting;
      entry.sentWaiting = waitingJson;
      this.broadcast({ type: 'waiting', project: entry.ref.id, items: waiting });
    }
    const summary = summarize(entry.ref.id, snapshot);
    summary.name = entry.ref.name;
    const json = JSON.stringify(summary);
    entry.summary = summary;
    if (json === entry.sent) return;
    entry.sent = json;
    this.broadcast({ type: 'summary', summary });
  }

  /** One tick: hot projects every time, quiet ones every COLD_EVERY ticks, spread over the ticks. */
  tick(now = Date.now()) {
    this.ticks += 1;
    let i = 0;
    for (const e of this.entries.values()) {
      const hub = e.hub;
      i += 1;
      if (!hub) continue;
      if (hub.hot(now) || (this.ticks + i) % COLD_EVERY === 0) hub.tick();
    }
  }

  /** Every project, ticked now (tests, and after an action). */
  tickAll() {
    for (const e of this.entries.values()) e.hub?.tick();
  }
}
