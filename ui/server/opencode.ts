// Live agent activity from opencode: its sessions live in one SQLite database (~/.local/share/opencode/opencode.db,
// or $XDG_DATA_HOME/opencode), not in transcript files. A session of this repo is a row of `session_v2` whose
// `directory` is the repo root; a subagent (a spec-run dispatched by spec-batch) has `parent_id`. Its messages are
// rows of `session_message`, read from the last seen `seq` on. The database is opened read-only, with Node's own
// `node:sqlite` - no dependency; without it (or without the database) this source is simply empty.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentSession } from '../shared/types.ts';
import { type NewEvent, describeTool, queueOfPrompt, runOfPrompt } from './sessions.ts';

/** A busy session whose last change is older than this is taken for a crashed one, unless a subagent of it works. */
export const OPENCODE_STALE_MS = 10 * 60 * 1000;
/** Sessions untouched for longer than this are not listed. */
const RECENT_MS = 12 * 60 * 60 * 1000;
/** On the first look at a session, log at most this many of its last messages. */
const BACKFILL_MESSAGES = 40;
const TASK_ID = /\b(T\d+-[A-Za-z0-9]+)\b/;
const REOPEN_MS = 30_000;

export function opencodeDb(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'opencode.db');
}

interface Row {
  [key: string]: unknown;
}
interface Statement {
  all(...params: unknown[]): Row[];
  get(...params: unknown[]): Row | undefined;
}
interface Database {
  prepare(sql: string): Statement;
  close(): void;
}

/** node:sqlite is loaded lazily, without its "experimental" warning on stderr. */
function openReadOnly(path: string): Database | null {
  const emit = process.emitWarning;
  try {
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
      if (String(typeof warning === 'string' ? warning : warning.message).includes('SQLite')) return;
      (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    const sqlite = process.getBuiltinModule?.('node:sqlite') as { DatabaseSync: new (path: string, options: object) => Database } | undefined;
    if (!sqlite) return null;
    const db = new sqlite.DatabaseSync(path, { readOnly: true });
    // Only the schema this reader knows (opencode 2: session_v2 + session_message).
    const tables = db.prepare("select name from sqlite_master where type = 'table' and name in ('session_v2', 'session_message')").all();
    if (tables.length !== 2) {
      db.close();
      return null;
    }
    return db;
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

/** opencode's tool names and arguments, in the shape describeTool knows from Claude Code. */
export function describeOpencodeTool(name: string, input: Record<string, unknown>, root: string): string {
  const s = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  switch (name) {
    case 'read':
    case 'write':
    case 'edit':
      return describeTool(name[0]!.toUpperCase() + name.slice(1), { file_path: s('path') || s('filePath') }, root);
    case 'shell':
    case 'bash':
      return describeTool('Bash', { command: s('command'), description: s('description') }, root);
    case 'grep':
    case 'glob':
      return describeTool(name === 'grep' ? 'Grep' : 'Glob', { pattern: s('pattern'), path: s('path') }, root);
    case 'subagent':
    case 'task':
      return describeTool('Agent', { description: s('description'), prompt: s('prompt') }, root);
    case 'skill':
      return describeTool('Skill', { skill: s('id') || s('name') }, root);
    case 'webfetch':
      return describeTool('WebFetch', { url: s('url') }, root);
    case 'websearch':
      return describeTool('WebSearch', { query: s('query') }, root);
    case 'todowrite':
      return describeTool('TodoWrite', {}, root);
    case 'execute': {
      const code = s('code').replace(/\s+/g, ' ').trim();
      return `execute ${code.length > 120 ? `${code.slice(0, 119)}…` : code}`;
    }
    default:
      return name;
  }
}

function short(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

interface Part {
  type?: string;
  name?: string;
  text?: string;
  state?: { status?: string; input?: Record<string, unknown>; error?: { message?: string } | string };
}

export interface ParsedMessage {
  events: NewEvent[];
  prompt?: string;
  lastAction?: string;
}

/** Log events from one opencode message (`session_message.type` and its `data` JSON). */
export function parseMessage(type: string, data: string, time: string, root: string): ParsedMessage {
  let body: { text?: string; content?: Part[] };
  try {
    body = JSON.parse(data);
  } catch {
    return { events: [] };
  }
  const base = { time, source: 'agent' as const, scope: '', task: null };
  if (type === 'user' && typeof body.text === 'string' && body.text.trim()) {
    const text = body.text;
    const event = text.startsWith('/')
      ? { ...base, level: 'info' as const, text: `command: ${short(text, 200)}` }
      : { ...base, level: 'info' as const, text: `prompt: ${short(text, 200)}`, detail: text.slice(0, 4000) };
    return { events: [event], prompt: text };
  }
  if (type !== 'assistant' || !Array.isArray(body.content)) return { events: [] };
  const events: NewEvent[] = [];
  let lastAction: string | undefined;
  for (const part of body.content) {
    if (part.type === 'tool' && part.name) {
      lastAction = describeOpencodeTool(part.name, part.state?.input ?? {}, root);
      events.push({ ...base, level: 'info', text: lastAction });
      if (part.state?.status === 'error') {
        const error = typeof part.state.error === 'string' ? part.state.error : (part.state.error?.message ?? 'failed');
        events.push({ ...base, level: 'warn', text: `tool error: ${short(error, 200)}` });
      }
    } else if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      events.push({ ...base, level: 'info', text: `» ${short(part.text, 240)}`, detail: part.text.length > 240 ? part.text.slice(0, 8000) : undefined });
    }
  }
  return { events, lastAction };
}

interface SessionRow {
  id: string;
  parent: string | null;
  title: string | null;
  created: number;
  updated: number;
  busy: number | null;
  idle: number | null;
  model: string | null;
}

interface Tracked {
  row: SessionRow;
  session: AgentSession;
  seq: number;
  /** The last activity: the session row or its newest message. */
  touched: number;
}

/** A run of a task, as timing.ts counts them. */
export interface OpencodeRun {
  queue: string;
  task: string;
  start: string;
  end: string;
  active: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** Busy since `time_busy` until `time_idle` passes it. (`time_suspended` is set at the start of every turn too.) */
const isBusy = (r: SessionRow) => r.busy !== null && (r.idle === null || r.idle < r.busy);

function modelOf(json: string | null): string | null {
  if (!json) return null;
  try {
    const m = JSON.parse(json) as { id?: string };
    return m.id ?? null;
  } catch {
    return null;
  }
}

interface SourceRow extends SessionRow {
  directory: string;
}

/**
 * The opencode database, shared by the watchers of every project of the dashboard: one read-only connection, and the
 * session rows of all directories read with one query, again only when the database changed (`PRAGMA data_version`
 * moves with every commit of another connection) - not once per project per second.
 */
export class OpencodeSource {
  readonly path: string | null;
  private db: Database | null = null;
  private openedAt = 0;
  private statements = new Map<string, Statement>();
  private recent: { version: number; since: number; at: number; rows: SourceRow[] } | null = null;
  private all: { version: number; at: number; rows: SourceRow[] } | null = null;
  /** The roots of every project: a session belongs to the deepest root its directory is in (a nested worktree). */
  roots: string[] = [];

  constructor(path: string | null) {
    this.path = path;
  }

  /** The database, opened on first use and retried now and then while it is missing. */
  database(): Database | null {
    if (this.db || !this.path) return this.db;
    if (Date.now() - this.openedAt < REOPEN_MS) return null;
    this.openedAt = Date.now();
    if (!existsSync(this.path)) return null;
    this.db = openReadOnly(this.path);
    return this.db;
  }

  get available(): boolean {
    return this.database() !== null;
  }

  close() {
    this.db?.close();
    this.db = null;
    this.statements.clear();
    this.recent = null;
    this.all = null;
  }

  prepare(sql: string): Statement {
    const db = this.database();
    if (!db) throw new Error('no opencode database');
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /** Changes with every write to the database by another connection; -1 when it cannot be read. */
  version(): number {
    try {
      return Number(this.prepare('pragma data_version').get()?.data_version ?? -1);
    } catch {
      return -1;
    }
  }

  private select(where: string, params: unknown[], limit: number): SourceRow[] {
    const sql = `select id, parent_id as parent, directory, title, time_created as created, time_updated as updated,
        time_busy as busy, time_idle as idle, model from session_v2
      where time_archived is null ${where} order by time_updated desc limit ${limit}`;
    return this.prepare(sql).all(...params).map((r) => ({
      id: String(r.id),
      parent: (r.parent as string | null) ?? null,
      directory: String(r.directory ?? ''),
      title: (r.title as string | null) ?? null,
      created: Number(r.created),
      updated: Number(r.updated),
      busy: r.busy === null ? null : Number(r.busy),
      idle: r.idle === null ? null : Number(r.idle),
      model: modelOf((r.model as string | null) ?? null),
    }));
  }

  /** Sessions of every directory changed after `since`, newest first. */
  recentRows(since: number, now = Date.now()): SourceRow[] {
    const version = this.version();
    const c = this.recent;
    // The cached rows hold everything newer than their own `since`; a later `since` only filters them.
    if (!c || version === -1 || c.version !== version || since < c.since || now - c.at > 60_000) {
      this.recent = { version, since, at: now, rows: this.select('and time_updated > ?', [since], 5000) };
    }
    return this.recent!.rows.filter((r) => r.updated > since);
  }

  /** Every session (for task timing), newest first. */
  allRows(now = Date.now()): SourceRow[] {
    const version = this.version();
    if (!this.all || version === -1 || this.all.version !== version || now - this.all.at > 60_000) {
      this.all = { version, at: now, rows: this.select('', [], 20000) };
    }
    return this.all.rows;
  }

  /** Whether a session directory belongs to `root`: inside it, and not inside a deeper root of another project. */
  belongs(directory: string, root: string): boolean {
    const inside = (r: string) => directory === r || directory.startsWith(`${r}/`);
    if (!inside(root)) return false;
    return !this.roots.some((r) => r.length > root.length && inside(r));
  }
}

export class OpencodeWatcher {
  private source: OpencodeSource;
  private ownSource: boolean;
  private root: string;
  private tracked = new Map<string, Tracked>();
  private prompts = new Map<string, string | null>();
  /** data_version at the last read. */
  private version: number | null = null;
  queueRoot = 'docs/specs';
  queues: string[] = [];

  /** `source`: the shared database of a workspace, or the path of one (null: no opencode). */
  constructor(source: OpencodeSource | string | null, root: string) {
    this.ownSource = !(source instanceof OpencodeSource);
    this.source = source instanceof OpencodeSource ? source : new OpencodeSource(source);
    this.root = root;
  }

  get path(): string | null {
    return this.source.path;
  }

  get available(): boolean {
    return this.source.available;
  }

  close() {
    if (this.ownSource) this.source.close();
  }

  private rows(since: number | null, now = Date.now()): SessionRow[] {
    const rows = since === null ? this.source.allRows(now) : this.source.recentRows(since, now);
    return rows.filter((r) => this.source.belongs(r.directory, this.root)).slice(0, 200);
  }

  /** The first prompt of a session (it names the task and the queue), cached. */
  private promptOf(id: string): string | null {
    if (this.prompts.has(id)) return this.prompts.get(id) ?? null;
    const row = this.source.prepare("select data from session_message where session_id = ? and type = 'user' order by seq limit 1").get(id);
    let text: string | null = null;
    try {
      text = row ? ((JSON.parse(String(row.data)) as { text?: string }).text ?? null) : null;
    } catch {}
    this.prompts.set(id, text);
    return text;
  }

  private taskOf(prompt: string | null): { task: string | null; queue: string | null } {
    if (!prompt) return { task: null, queue: null };
    const run = runOfPrompt(prompt);
    if (run && this.queues.includes(run.queue)) return run;
    return { task: prompt.match(TASK_ID)?.[1] ?? null, queue: queueOfPrompt(prompt, this.queueRoot, this.queues) };
  }

  private label(s: AgentSession): string {
    if (s.role === 'subagent') return `opencode subagent ${s.task ?? s.description ?? s.id.slice(-6)}`;
    return `opencode ${s.id.slice(4, 12)}`;
  }

  /** Reads the sessions of this repo and the messages added since the last poll; returns the new events in order. */
  poll(now = Date.now()): NewEvent[] {
    if (!this.source.database()) return [];
    try {
      return this.read(now);
    } catch {
      // another schema after an opencode update, or the database went away: reopened later
      this.source.close();
      return [];
    }
  }

  private read(now: number): NewEvent[] {
    // Nothing was written to the database since the last look: no new message, only activity can age.
    const version = this.source.version();
    if (version !== -1 && version === this.version) {
      this.markActive(now);
      return [];
    }
    this.version = version;
    const rows = this.rows(now - RECENT_MS, now);
    const events: NewEvent[] = [];
    const messages = this.source.prepare('select seq, type, time_created as created, time_updated as updated, data from session_message where session_id = ? and seq > ? order by seq limit 500');
    const lastSeqs = this.source.prepare('select seq from session_message where session_id = ? order by seq desc limit ?');
    for (const row of rows) {
      let t = this.tracked.get(row.id);
      const isNew = !t;
      if (!t) {
        const prompt = this.promptOf(row.id);
        const { task, queue } = this.taskOf(prompt);
        const recent = lastSeqs.all(row.id, BACKFILL_MESSAGES + 1);
        const seq = recent.length > BACKFILL_MESSAGES ? Number(recent.at(-1)?.seq ?? 0) : -1;
        t = {
          row,
          seq,
          touched: row.updated,
          session: {
            id: row.id,
            agent: 'opencode',
            role: row.parent ? 'subagent' : 'main',
            parent: row.parent,
            description: row.parent ? row.title : null,
            title: row.title,
            updated: iso(row.updated),
            active: false,
            task,
            queue,
            lastAction: null,
            model: row.model,
          },
        };
        this.tracked.set(row.id, t);
      }
      const before = t.row;
      t.row = row;
      t.session.title = row.title;
      if (row.parent) t.session.description = row.title;
      t.session.model = row.model ?? t.session.model;
      const busy = isBusy(row);
      // An idle session that did not change since the last poll has nothing new; a busy one is always looked at.
      const unchanged = !isNew && before.updated === row.updated && before.idle === row.idle && before.busy === row.busy;
      if (unchanged && !busy) continue;
      const list = messages.all(row.id, t.seq);
      list.forEach((m, i) => {
        const updated = Number(m.updated);
        t.touched = Math.max(t.touched, updated, row.updated);
        const parsed = parseMessage(String(m.type), String(m.data), iso(Number(m.created)), this.root);
        if (parsed.lastAction) t.session.lastAction = parsed.lastAction;
        // The newest answer of a busy session may still grow (a tool running): it is logged once it is followed.
        if (busy && i === list.length - 1 && m.type === 'assistant') return;
        t.seq = Number(m.seq);
        for (const e of parsed.events) events.push({ ...e, scope: this.label(t.session), task: t.session.task });
      });
      t.touched = Math.max(t.touched, row.updated);
      t.session.updated = iso(t.touched);
    }
    const live = new Set(rows.map((r) => r.id));
    for (const id of this.tracked.keys()) if (!live.has(id)) this.tracked.delete(id);
    this.markActive(now);
    return events.sort((a, b) => a.time.localeCompare(b.time));
  }

  /** Busy and recently changed, or busy while a subagent of it works (spec-batch waits for its spec-run). */
  private markActive(now: number) {
    const all = [...this.tracked.values()];
    for (const t of all) t.session.active = isBusy(t.row) && now - t.touched < OPENCODE_STALE_MS;
    for (const t of all) {
      if (t.session.active || !isBusy(t.row)) continue;
      t.session.active = all.some((c) => c.row.parent === t.row.id && c.session.active);
    }
  }

  sessions(): AgentSession[] {
    return [...this.tracked.values()].map((t) => t.session);
  }

  /** Every task run of this repo in opencode: a session whose first prompt names the queue and the task. */
  runs(now = Date.now()): OpencodeRun[] {
    if (!this.source.database()) return [];
    const out: OpencodeRun[] = [];
    try {
      for (const row of this.rows(null, now)) {
        const prompt = this.promptOf(row.id);
        const run = prompt ? runOfPrompt(prompt) : null;
        if (!run) continue;
        const busy = isBusy(row);
        const tracked = this.tracked.get(row.id);
        const active = tracked ? tracked.session.active : busy && now - row.updated < OPENCODE_STALE_MS;
        const end = busy ? row.updated : (row.idle ?? row.updated);
        out.push({ ...run, start: iso(row.created), end: iso(Math.max(end, row.created)), active });
      }
    } catch {
      this.source.close();
    }
    return out;
  }
}
