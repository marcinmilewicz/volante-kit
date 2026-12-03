// Live agent activity from Claude Code transcripts: <transcripts>/<session>.jsonl for a session (an interactive
// spec-batch, or one `claude -p` run of the headless loop) and <session>/subagents/agent-<id>.jsonl (+ .meta.json)
// for the spec-run subagents it dispatches. The files are only read, from the last read offset on.
import { type Stats, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import type { AgentSession, LogEvent } from '../shared/types.ts';

export type NewEvent = Omit<LogEvent, 'seq' | 'project'>;

/** A session counts as active while its transcript changed in the last ACTIVE_MS. */
export const ACTIVE_MS = 90_000;
/** On the first look at a transcript, read at most this much of its end (older activity is history). */
const BACKFILL_BYTES = 256 * 1024;
/** Transcripts untouched for longer than this are not listed at all. */
const RECENT_MS = 12 * 60 * 60 * 1000;
/** How often an old transcript (or an old session directory) is looked at again. */
const STALE_RECHECK_MS = 30_000;
const TASK_ID = /\b(T\d+-[A-Za-z0-9]+)\b/;

interface Tracked {
  path: string;
  session: AgentSession;
  offset: number;
  rest: string;
  mtimeMs: number;
  seenPrompt: boolean;
}

function short(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** One line describing a tool call: the tool and the one argument that says what it does. */
export function describeTool(name: string, input: Record<string, unknown>, root: string): string {
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');
  const path = (key: string) => {
    const p = str(key);
    return p.startsWith(`${root}/`) ? relative(root, p) : p;
  };
  switch (name) {
    case 'Bash':
      return `$ ${short(str('command'), 140)}${str('description') ? `  # ${short(str('description'), 60)}` : ''}`;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
      return `${name} ${path('file_path') || path('notebook_path')}`;
    case 'Grep':
    case 'Glob':
      return `${name} ${short(str('pattern'), 100)}${str('path') ? ` in ${path('path')}` : ''}`;
    case 'Agent':
    case 'Task':
      return `${name}: ${short(str('description') || str('prompt'), 120)}`;
    case 'Skill':
      return `Skill ${str('skill')}${str('args') ? ` ${short(str('args'), 80)}` : ''}`;
    case 'WebFetch':
      return `WebFetch ${short(str('url'), 120)}`;
    case 'WebSearch':
      return `WebSearch ${short(str('query'), 120)}`;
    case 'TodoWrite':
      return 'TodoWrite (plan updated)';
    default:
      return name;
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && (part as { type?: string }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

export interface ParsedLine {
  events: NewEvent[];
  title?: string;
  prompt?: string;
  model?: string;
  lastAction?: string;
}

/** Log events from one transcript line; everything else in the line (tokens, ids, raw requests) is ignored. */
export function parseLine(line: string, label: string, root: string): ParsedLine {
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line);
  } catch {
    return { events: [] };
  }
  const time = typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString();
  const base = { time, source: 'agent' as const, scope: label, task: null };
  if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') return { events: [], title: entry.aiTitle };
  const message = entry.message as { content?: unknown; model?: string } | undefined;
  if (entry.type === 'user' && message) {
    const content = message.content;
    if (typeof content === 'string' || (Array.isArray(content) && content.some((c) => c?.type === 'text'))) {
      const text = textOf(content);
      const command = text.match(/<command-name>\/?([^<]+)<\/command-name>/);
      if (command) {
        const args = text.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? '';
        const prompt = `/${command[1]} ${args}`.trim();
        return { events: [{ ...base, level: 'info', text: `command: ${short(prompt, 200)}` }], prompt };
      }
      if (!text.trim() || text.startsWith('<')) return { events: [] };
      return { events: [{ ...base, level: 'info', text: `prompt: ${short(text, 200)}`, detail: text.slice(0, 4000) }], prompt: text };
    }
    const errors = Array.isArray(content) ? content.filter((c) => c?.type === 'tool_result' && c.is_error) : [];
    return {
      events: errors.map((c) => ({ ...base, level: 'warn' as const, text: `tool error: ${short(textOf(c.content) || String(c.content ?? ''), 200)}` })),
    };
  }
  if (entry.type === 'assistant' && message && Array.isArray(message.content)) {
    const events: NewEvent[] = [];
    let lastAction: string | undefined;
    for (const part of message.content as Record<string, unknown>[]) {
      if (part.type === 'tool_use') {
        lastAction = describeTool(String(part.name), (part.input ?? {}) as Record<string, unknown>, root);
        events.push({ ...base, level: 'info', text: lastAction });
      } else if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        events.push({ ...base, level: 'info', text: `» ${short(part.text, 240)}`, detail: part.text.length > 240 ? part.text.slice(0, 8000) : undefined });
      }
    }
    return { events, model: message.model, lastAction };
  }
  return { events: [] };
}

function readFrom(path: string, offset: number, size: number): string {
  const length = size - offset;
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, offset);
  } finally {
    closeSync(fd);
  }
  return buffer.toString('utf8');
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function readMeta(path: string): { description?: string; finished?: boolean } {
  try {
    return JSON.parse(readFileSync(path.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** "do one run for the queue `docs/specs/auth`, task `T01-02`" (spec-batch and the loop) or "/spec-run auth T01-02". */
export function runOfPrompt(prompt: string): { queue: string; task: string } | null {
  const run = prompt.match(/one run for the queue\s+`?([^\s`,]+?)`?,?\s+task\s+`?(T\d+-[A-Za-z0-9]+)\b/);
  if (run?.[1] && run[2]) return { queue: basename(run[1]), task: run[2] };
  const command = prompt.match(/^\/spec-run\s+([A-Za-z0-9._-]+)\s+(T\d+-[A-Za-z0-9]+)\b/);
  if (command?.[1] && command[2]) return { queue: command[1], task: command[2] };
  return null;
}

/** Which queue a prompt is about: `<queue.root>/<name>` in it, or a `/spec-batch <name>` style command. */
export function queueOfPrompt(prompt: string, queueRoot: string, queues: string[]): string | null {
  const escaped = queueRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const byPath = prompt.match(new RegExp(`${escaped}/([A-Za-z0-9._-]+)`));
  if (byPath?.[1] && queues.includes(byPath[1])) return byPath[1];
  const byCommand = prompt.match(/\/?spec-(?:batch|run)\s+([A-Za-z0-9._-]+)/);
  if (byCommand?.[1] && queues.includes(byCommand[1])) return byCommand[1];
  return queues.find((q) => new RegExp(`\\b${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(prompt)) ?? null;
}

export class SessionWatcher {
  private tracked = new Map<string, Tracked>();
  /** Old transcripts and session directories: path -> when to look at it again. */
  private stale = new Map<string, number>();
  private dir: string | null;
  private root: string;
  queueRoot = 'docs/specs';
  queues: string[] = [];

  constructor(dir: string | null, root: string) {
    this.dir = dir;
    this.root = root;
  }

  /**
   * Recent transcripts with their stat. A repo collects hundreds of old transcripts; one untouched for RECENT_MS is
   * looked at again only every STALE_RECHECK_MS (a resumed session appends to its old file), not every second.
   */
  private files(now = Date.now()): { path: string; stat: Stats }[] {
    const dir = this.dir;
    if (!dir || !existsSync(dir)) return [];
    const out: { path: string; stat: Stats }[] = [];
    const consider = (path: string) => {
      const skipUntil = this.stale.get(path);
      if (skipUntil !== undefined && now < skipUntil) return;
      try {
        const stat = statSync(path);
        if (now - stat.mtimeMs < RECENT_MS) {
          this.stale.delete(path);
          out.push({ path, stat });
        } else this.stale.set(path, now + STALE_RECHECK_MS);
      } catch {
        this.stale.delete(path);
      }
    };
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) consider(join(dir, entry.name));
      else if (entry.isDirectory()) {
        // A session directory changes when its subagents/ appears, subagents/ when a subagent starts: an old pair
        // is skipped like an old transcript (its subagents are old too, unless one is still being read).
        const session = join(dir, entry.name);
        const sub = join(session, 'subagents');
        const skipUntil = this.stale.get(sub);
        if (skipUntil !== undefined && now < skipUntil) continue;
        const changed = Math.max(mtimeOf(session), mtimeOf(sub));
        if (now - changed >= RECENT_MS) {
          this.stale.set(sub, now + STALE_RECHECK_MS);
          continue;
        }
        this.stale.delete(sub);
        let names: string[] = [];
        try {
          names = readdirSync(sub);
        } catch {}
        for (const f of names) if (f.endsWith('.jsonl')) consider(join(sub, f));
      }
    }
    return out;
  }

  /** Reads what was appended since the last poll; returns the new events in order. */
  poll(): NewEvent[] {
    const events: NewEvent[] = [];
    for (const { path, stat } of this.files()) {
      let t = this.tracked.get(path);
      if (!t) {
        const isSub = basename(join(path, '..')) === 'subagents';
        const id = basename(path, '.jsonl');
        const parent = isSub ? basename(join(path, '..', '..')) : null;
        const offset = Math.max(0, stat.size - BACKFILL_BYTES);
        t = {
          path,
          offset,
          rest: '',
          mtimeMs: 0,
          seenPrompt: false,
          session: {
            id,
            agent: 'claude',
            role: isSub ? 'subagent' : 'main',
            parent,
            description: null,
            title: null,
            updated: stat.mtime.toISOString(),
            active: false,
            task: null,
            queue: null,
            lastAction: null,
            model: null,
          },
        };
        // The prompt (task id, queue) is the first line; read it even when the backfill starts later.
        if (offset > 0) {
          const head = readFrom(path, 0, Math.min(stat.size, 64 * 1024)).split('\n');
          for (const line of head.slice(0, 40)) {
            const parsed = parseLine(line, '', this.root);
            if (parsed.prompt) {
              this.applyPrompt(t, parsed.prompt);
              break;
            }
          }
          t.rest = 'skip-partial-line';
        }
        this.tracked.set(path, t);
      }
      const meta = t.session.role === 'subagent' ? readMeta(path) : {};
      t.session.description = meta.description ?? t.session.description;
      t.session.updated = stat.mtime.toISOString();
      t.session.active = Date.now() - stat.mtimeMs < ACTIVE_MS && !meta.finished;
      if (stat.size < t.offset) {
        t.offset = 0;
        t.rest = '';
      }
      if (stat.size === t.offset) continue;
      let chunk = readFrom(path, t.offset, stat.size);
      t.offset = stat.size;
      if (t.rest === 'skip-partial-line') {
        const nl = chunk.indexOf('\n');
        chunk = nl === -1 ? '' : chunk.slice(nl + 1);
        t.rest = '';
      }
      const lines = (t.rest + chunk).split('\n');
      t.rest = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = parseLine(line, this.label(t), this.root);
        if (parsed.title) t.session.title = parsed.title;
        if (parsed.model) t.session.model = parsed.model;
        if (parsed.lastAction) t.session.lastAction = parsed.lastAction;
        if (parsed.prompt && !t.seenPrompt) this.applyPrompt(t, parsed.prompt);
        for (const event of parsed.events) events.push({ ...event, scope: this.label(t), task: t.session.task });
      }
    }
    return events.sort((a, b) => a.time.localeCompare(b.time));
  }

  private applyPrompt(t: Tracked, prompt: string) {
    t.seenPrompt = true;
    const run = runOfPrompt(prompt);
    if (run && this.queues.includes(run.queue)) {
      t.session.task = run.task;
      t.session.queue = run.queue;
      return;
    }
    t.session.task = prompt.match(TASK_ID)?.[1] ?? null;
    t.session.queue = queueOfPrompt(prompt, this.queueRoot, this.queues);
  }

  private label(t: Tracked): string {
    const s = t.session;
    if (s.role === 'subagent') return `subagent ${s.task ?? s.description ?? s.id.slice(-6)}`;
    return `session ${s.id.slice(0, 8)}`;
  }

  sessions(): AgentSession[] {
    return [...this.tracked.values()]
      .map((t) => t.session)
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, 30);
  }
}
