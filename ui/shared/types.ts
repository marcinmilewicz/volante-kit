// The contract between the dashboard server (ui/server) and the React app (ui/src). Everything here is plain JSON.

export type TaskKind = 'task' | 'fix' | 'decision' | 'action' | 'session' | 'check';
export type TaskStatus = 'todo' | 'done' | 'blocked' | 'waiting' | 'uncommitted';

/**
 * Where a task stands from the user's point of view, derived from status, kind, dependencies and activity:
 * running   - an agent is working on it right now (a live session names its id),
 * ready     - the loop would take it (todo, dependencies done; the first one is `next`),
 * later     - todo, but a dependency is not done yet,
 * waiting   - a user task (decision, action, session, check) waits for you,
 * blocked / uncommitted - the agent stopped and needs a human,
 * done.
 */
export type TaskState = 'running' | 'ready' | 'later' | 'waiting' | 'blocked' | 'uncommitted' | 'done';

export interface TaskRun {
  start: string;
  end: string;
  /** The run is still going (its transcript changed in the last 90 s). */
  active: boolean;
}

/**
 * How long a task took. `agent`: the sum of its agent runs, from the transcripts (exact). `commits`: no transcript
 * left - the time from the parent commit to the task commit (an estimate, only when that gap is under 3 h).
 */
export interface TaskTiming {
  source: 'agent' | 'commits';
  /** All runs, the running one up to the snapshot time. */
  seconds: number;
  /** Finished runs only; a client adds (now - runningSince) for a live counter. */
  finishedSeconds: number;
  runningSince: string | null;
  runs: TaskRun[];
}

export interface Task {
  id: string;
  title: string;
  kind: TaskKind;
  spec: string | null;
  depends_on: string[];
  status: TaskStatus;
  date: string | null;
  commit: string | null;
  gates: string[];
  read: string[];
  scope: string | null;
  done_when: string[];
  note: string | null;
  state: TaskState;
  /** Done agent tasks: true = covered by a green gate run, false = committed but not verified yet. Else null. */
  verified: boolean | null;
  /** Dependencies that are not done yet. */
  blockedBy: string[];
  /** Tasks that list this one in depends_on. */
  unblocks: string[];
  timing: TaskTiming | null;
}

export interface Verification {
  status: 'green' | 'red';
  commit: string | null;
  date: string | null;
  failed: string[];
  since: string | null;
}

export interface QueueCounts {
  total: number;
  done: number;
  ready: number;
  later: number;
  waiting: number;
  blocked: number;
  uncommitted: number;
  running: number;
}

export interface Queue {
  name: string;
  /** Path relative to the repo root. */
  dir: string;
  error: string | null;
  tasks: Task[];
  counts: QueueCounts;
  next: string | null;
  nextFix: string | null;
  verification: Verification | null;
  pending: { pending: boolean; tasks: string[]; reason: string };
  lint: { errors: string[]; warnings: string[] };
  specs: string[];
  /** Agent time of the queue: the sum of task timings, and how many tasks have one. */
  time: { seconds: number; tasks: number; estimated: number };
  /** ISO time of the last change of state.yaml. */
  updated: string | null;
  /**
   * Whether the dashboard can remove the queue. `finished`: one confirmation is enough. Otherwise `reason` says why it
   * is not finished and `warnings` what removing it now breaks or moves to the trash; the user types its name.
   */
  removable: { ok: boolean; reason: string; how?: 'commit' | 'trash'; finished?: boolean; warnings?: string[] };
}

export interface Gate {
  name: string;
  run: string;
  final: boolean;
}

export interface Commit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  date: string;
  /** Task ids whose recorded commit is this one ("<queue>/<id>"). */
  tasks: string[];
}

export interface GitInfo {
  branch: string | null;
  head: string | null;
  /** Tracked files with uncommitted changes. */
  dirty: string[];
  ahead: number | null;
  behind: number | null;
  upstream: string | null;
}

export interface AgentSession {
  id: string;
  /** Where the session was read from: Claude Code transcripts or the opencode database. */
  agent: 'claude' | 'opencode';
  /** main = a top-level session (an interactive spec-batch, or one `claude -p` of the loop). */
  role: 'main' | 'subagent';
  parent: string | null;
  description: string | null;
  title: string | null;
  updated: string;
  active: boolean;
  /** The task id the session works on, when its prompt names one. */
  task: string | null;
  queue: string | null;
  lastAction: string | null;
  model: string | null;
}

export interface RunLogDir {
  kind: 'loop' | 'gates';
  name: string;
  path: string;
  updated: string;
  files: { name: string; size: number; updated: string }[];
}

export interface Project {
  root: string;
  name: string;
  kitVersion: string | null;
  lockVersion: string | null;
  configErrors: string[];
  queueRoot: string;
  committed: boolean;
  language: string;
  verifyMode: string;
  gates: Gate[];
  skillsPath: string;
  transcripts: string | null;
  /** The opencode database, when opencode is installed (its sessions of this repo are read too). */
  opencode: string | null;
}

export interface Snapshot {
  project: Project;
  git: GitInfo;
  queues: Queue[];
  sessions: AgentSession[];
  commits: Commit[];
  runs: RunLogDir[];
  /** How desktop notifications are sent (e.g. "Notification Center"), or null when they are off or unavailable. */
  notify: string | null;
  generated: string;
}

export type LogSource = 'queue' | 'git' | 'agent' | 'gates' | 'system';
export type LogLevel = 'info' | 'success' | 'warn' | 'error';

export interface LogEvent {
  seq: number;
  /** The id of the project the event comes from (null: the dashboard itself). */
  project: string | null;
  time: string;
  source: LogSource;
  level: LogLevel;
  /** A short label: a queue name, a session, a gate. */
  scope: string | null;
  task: string | null;
  text: string;
  detail?: string;
}

/** A task that started to need the user: a user task now waiting, or an agent task that stopped. */
export interface AttentionItem {
  /** The project id and its display name. */
  project: string;
  projectName: string;
  queue: string;
  task: string;
  kind: TaskKind;
  title: string;
  state: 'waiting' | 'blocked' | 'uncommitted';
  note: string | null;
}

/** A project of the dashboard: one checkout (a repo, or a worktree of one) with a .volante-kit/config.json. */
export interface ProjectRef {
  /** Stable for the life of the server; used in URLs (#/p/<id>/...). */
  id: string;
  name: string;
  root: string;
  /** The id of the main checkout when this one is a git worktree of it. */
  worktreeOf: string | null;
  /** How it got on the list: named on the command line or in ui.json, found by a scan, a worktree of one, or another machine's dashboard. */
  source: 'cli' | 'config' | 'scan' | 'worktree' | 'remote';
  /** The remote (ui.json `remotes`) whose dashboard shows this project; null for a project of this machine. */
  machine: string | null;
}

/** Another machine's dashboard this one shows the projects of (ui.json `remotes`). */
export interface RemoteStatus {
  name: string;
  url: string;
  online: boolean;
  /** When it came online or went offline; null: never reached since the server started (and nothing cached). */
  since: string | null;
  /** Why it is offline (the last connection error). */
  error: string | null;
}

export interface WorkspaceInfo {
  /** Changes when the server restarts: the client then drops its log instead of continuing it. */
  instance: string;
  projects: ProjectRef[];
  /** The project the dashboard was started in (opened first), if any. */
  home: string | null;
  /** The user's workspace file and the problems in it (shown in the dashboard). */
  config: { path: string | null; errors: string[] };
  notify: string | null;
  /** The other machines' dashboards, online or not. */
  remotes: RemoteStatus[];
}

/** Something that needs a look, as the overview lists it; the client turns queue/task into a link. */
export interface AttentionEntry {
  level: 'red' | 'amber' | 'muted';
  text: string;
  queue: string | null;
  task: string | null;
  /** Links to the "waiting for you" list rather than to a task. */
  waiting?: boolean;
}

/**
 * What the views over all projects need of one project, small enough to stream for every project: the full Snapshot
 * (every task of every queue - 500 KB in a big repo) goes only to clients looking at that project.
 */
export interface ProjectSummary {
  id: string;
  /** loading: the first read of the project is still going. */
  state: 'loading' | 'ready';
  name: string;
  root: string;
  branch: string | null;
  totals: { queues: number; total: number; done: number; ready: number; waiting: number; stuck: number; running: number; red: number };
  /** Active sessions, then the most recent one. */
  sessions: AgentSession[];
  /** Running tasks with their timing (the Now panel). */
  running: { queue: string; task: Task }[];
  attention: AttentionEntry[];
  skillsPath: string;
  /** The last change: a queue's state.yaml or an agent session. */
  updated: string | null;
}

/**
 * A task that waits for the user (a user task) or stopped (blocked, uncommitted), as the list over all projects shows
 * it; sent apart from the summary, and only when the list changes (a big repo has a few hundred checks).
 */
export interface WaitingItem {
  queue: string;
  id: string;
  title: string;
  kind: TaskKind;
  state: TaskState;
  status: TaskStatus;
  date: string | null;
  /** At most 600 characters. */
  note: string | null;
  /** The first five, each at most 240 characters; `doneWhenTotal` says how many there are. */
  done_when: string[];
  doneWhenTotal: number;
  unblocks: string[];
}

export type ServerMessage =
  | { type: 'hello'; workspace: WorkspaceInfo }
  | { type: 'workspace'; workspace: WorkspaceInfo }
  | { type: 'summary'; summary: ProjectSummary }
  | { type: 'waiting'; project: string; items: WaitingItem[] }
  | { type: 'snapshot'; project: string; snapshot: Snapshot }
  | { type: 'log'; events: LogEvent[]; reset?: boolean }
  | { type: 'attention'; items: AttentionItem[] };
