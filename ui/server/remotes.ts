// The projects of another machine's dashboard (ui.json `remotes`), shown next to this machine's own: a volante-kit-ui
// running there reads its repos, transcripts and logs locally, and this server follows its event stream over the
// network (Tailscale: `tailscale serve` there, `--allow-host <its name>`). Nothing of the other machine is read
// directly - no mounts, no ssh.
//
// - One stream per remote without a focus: the project list, the summaries, the waiting tasks, the log, the
//   attention items. A second stream with ?focus=<project> runs only while a client of this server looks at one of
//   its projects - the full snapshot of a big repo is 500 KB, sent only on change.
// - Ids get the remote's name in front (`mac:my-app`), log events get this server's sequence numbers. A
//   remote's own remotes are not passed on (no loops between two dashboards that list each other).
// - The other machine asleep or off: its projects stay listed with what was last known (kept on disk, so also after
//   a restart of this server), marked offline; the stream is tried again, every 2 s growing to 30 s.
// - Specs, commits, run logs and removing a queue go to the remote's API (a removal with its session token).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AttentionItem, LogEvent, ProjectRef, ProjectSummary, RemoteStatus, ServerMessage, Snapshot, WaitingItem } from '../shared/types.ts';
import type { RemoteConfig } from './registry.ts';

const LOG_LIMIT = 2000;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30_000;
/** The remote pings every 15 s; nothing for this long means the connection is dead (a machine gone to sleep). */
const SILENCE_MS = 45_000;
const REQUEST_MS = 15_000;
const SAVE_AFTER_MS = 5000;

export const REMOTE_SEP = ':';

export interface RemoteHooks {
  /** This server's next event sequence number. */
  seq: () => number;
  /** A message for the clients, ids already mapped to this server's. */
  emit: (message: ServerMessage) => void;
  /** The project list or the online state changed (the workspace sends a new WorkspaceInfo). */
  changed: () => void;
  /** Where the last known state is kept between restarts; null = memory only. */
  cacheDir: string | null;
}

interface Saved {
  url: string;
  since: string | null;
  refs: ProjectRef[];
  summaries: ProjectSummary[];
  waiting: [string, WaitingItem[]][];
}

/** Reads a server-sent event stream; resolves when it ends, rejects on an error or after SILENCE_MS of nothing. */
async function readStream(url: string, signal: AbortSignal, onMessage: (message: ServerMessage) => void): Promise<void> {
  const res = await fetch(url, { signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText || 'no stream'}`);
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n');
      if (data) onMessage(JSON.parse(data) as ServerMessage);
    }
  }
}

/** A stream with a watchdog: aborted when the remote has been silent too long. */
async function follow(url: string, stop: AbortSignal, onMessage: (message: ServerMessage) => void): Promise<void> {
  const ctl = new AbortController();
  const onStop = () => ctl.abort();
  stop.addEventListener('abort', onStop);
  let heard = Date.now();
  let silent = false;
  const watchdog = setInterval(() => {
    if (Date.now() - heard > SILENCE_MS) {
      silent = true;
      ctl.abort();
    }
  }, 5000);
  watchdog.unref?.();
  try {
    // Pings (": ping") are not messages, but they are bytes: any chunk counts as a sign of life.
    await readStream(url, ctl.signal, (message) => {
      heard = Date.now();
      onMessage(message);
    }).catch((error: Error) => {
      throw silent ? new Error(`no answer for ${SILENCE_MS / 1000} s`) : error;
    });
  } finally {
    clearInterval(watchdog);
    stop.removeEventListener('abort', onStop);
  }
}

function reason(error: unknown): string {
  const e = error as Error & { cause?: { code?: string; message?: string } };
  return e.cause?.code ?? e.cause?.message ?? e.message ?? String(error);
}

export class Remote {
  readonly name: string;
  readonly url: string;
  private hooks: RemoteHooks;
  private online = false;
  private since: string | null = null;
  private error: string | null = null;
  private refs: ProjectRef[] = [];
  private summaries = new Map<string, ProjectSummary>();
  private waiting = new Map<string, WaitingItem[]>();
  private snapshots = new Map<string, Snapshot>();
  private log: LogEvent[] = [];
  /** The remote server we follow and the last of its event numbers we have, to continue after a reconnect. */
  private instance: string | null = null;
  private remoteSeq = 0;
  private focusCount = new Map<string, number>();
  private focusStops = new Map<string, AbortController>();
  private stopper = new AbortController();
  private saveTimer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;

  constructor(config: RemoteConfig, hooks: RemoteHooks) {
    this.name = config.name;
    this.url = config.url;
    this.hooks = hooks;
    this.load();
  }

  start() {
    void this.run();
  }

  stop() {
    this.stopper.abort();
    this.wake?.();
    this.flush();
  }

  /** `mac:my-app` for the remote's `my-app`. */
  localId(id: string): string {
    return `${this.name}${REMOTE_SEP}${id}`;
  }

  /** The remote's id of one of our ids, or null when the id is not of this remote. */
  remoteId(id: string): string | null {
    const prefix = `${this.name}${REMOTE_SEP}`;
    return id.startsWith(prefix) ? id.slice(prefix.length) : null;
  }

  status(): RemoteStatus {
    return { name: this.name, url: this.url, online: this.online, since: this.since, error: this.error };
  }

  projects(): ProjectRef[] {
    return this.refs;
  }

  projectSummaries(): ProjectSummary[] {
    return this.refs.map((r) => this.summaries.get(r.id)).filter((s): s is ProjectSummary => Boolean(s));
  }

  waitingLists(): { project: string; items: WaitingItem[] }[] {
    return [...this.waiting].filter(([id, items]) => items.length && this.has(id)).map(([project, items]) => ({ project, items }));
  }

  events(after: number): LogEvent[] {
    return this.log.filter((e) => e.seq > after);
  }

  has(id: string): boolean {
    return this.refs.some((r) => r.id === id);
  }

  snapshot(id: string): Snapshot | null {
    return this.snapshots.get(id) ?? null;
  }

  /** A client of ours looks at one of this remote's projects: follow its snapshot until the returned release. */
  focus(id: string): () => void {
    this.focusCount.set(id, (this.focusCount.get(id) ?? 0) + 1);
    if (!this.focusStops.has(id)) void this.followFocus(id);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.focusCount.get(id) ?? 1) - 1;
      if (left > 0) return void this.focusCount.set(id, left);
      this.focusCount.delete(id);
      this.focusStops.get(id)?.abort();
      this.focusStops.delete(id);
    };
  }

  /** A GET of the remote's project API (spec, commit, run-file, snapshot), or a removal of a queue there. */
  async request(id: string, rest: string, search: string, method: 'GET' | 'POST', body: unknown): Promise<{ status: number; body: unknown }> {
    const rid = this.remoteId(id);
    if (rid === null) return { status: 404, body: { error: `no project ${id}` } };
    if (!this.online) return { status: 503, body: { error: `${this.name} is offline${this.error ? ` (${this.error})` : ''}` } };
    const signal = AbortSignal.any([this.stopper.signal, AbortSignal.timeout(REQUEST_MS)]);
    try {
      const headers: Record<string, string> = {};
      if (method === 'POST') {
        // The remote's own check for a write: its session token, and an Origin of its own.
        const session = (await (await fetch(`${this.url}/api/session`, { signal })).json()) as { token: string | null };
        if (!session.token) return { status: 403, body: { error: `the dashboard on ${this.name} runs read-only` } };
        headers['x-vk-token'] = session.token;
        headers.origin = this.url;
        headers['content-type'] = 'application/json';
      }
      const res = await fetch(`${this.url}/api/p/${encodeURIComponent(rid)}/${rest}${search}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal,
      });
      return { status: res.status, body: await res.json().catch(() => ({ error: `${this.name} answered ${res.status}` })) };
    } catch (error) {
      return { status: 502, body: { error: `${this.name}: ${reason(error)}` } };
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.wake = null;
        done();
      }, ms);
      timer.unref?.();
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        done();
      };
    });
  }

  private async run() {
    let delay = RETRY_MIN_MS;
    while (!this.stopper.signal.aborted) {
      const params = new URLSearchParams();
      if (this.instance) {
        params.set('instance', this.instance);
        params.set('after', String(this.remoteSeq));
      }
      let lost = 'the connection closed';
      try {
        await follow(`${this.url}/api/events?${params}`, this.stopper.signal, (message) => {
          if (message.type === 'hello') delay = RETRY_MIN_MS;
          this.receive(message);
        });
      } catch (error) {
        lost = reason(error);
      }
      if (this.stopper.signal.aborted) return;
      this.setOffline(lost);
      await this.sleep(delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }

  private async followFocus(id: string) {
    const stop = new AbortController();
    this.focusStops.set(id, stop);
    const signal = AbortSignal.any([stop.signal, this.stopper.signal]);
    const rid = this.remoteId(id);
    while (rid !== null && !signal.aborted) {
      // Only the snapshot is wanted from this stream: the log is already there (after = the end of it).
      const params = new URLSearchParams({ focus: rid });
      if (this.instance) {
        params.set('instance', this.instance);
        params.set('after', String(Number.MAX_SAFE_INTEGER));
      }
      try {
        await follow(`${this.url}/api/events?${params}`, signal, (message) => {
          if (message.type !== 'snapshot' || message.project !== rid) return;
          this.snapshots.set(id, message.snapshot);
          this.hooks.emit({ type: 'snapshot', project: id, snapshot: message.snapshot });
        });
      } catch {}
      if (signal.aborted) break;
      await new Promise((done) => setTimeout(done, this.online ? RETRY_MIN_MS : RETRY_MAX_MS / 3).unref?.());
    }
  }

  private setOffline(error: string) {
    const was = this.online;
    const before = this.error;
    this.online = false;
    this.error = error;
    if (was) {
      this.since = new Date().toISOString();
      this.system(`${this.name} went offline (${error}) - its projects show what was last known`, 'warn');
      this.save();
    }
    // Every retry of a machine that stays off is not news: only a change of state or of the reason is.
    if (was || before !== error) this.hooks.changed();
  }

  private system(text: string, level: LogEvent['level']) {
    const event: LogEvent = { seq: this.hooks.seq(), project: null, time: new Date().toISOString(), source: 'system', level, scope: this.name, task: null, text };
    this.push([event]);
  }

  private push(events: LogEvent[]) {
    if (!events.length) return;
    this.log.push(...events);
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
    this.hooks.emit({ type: 'log', events });
  }

  /** A project of the remote machine itself (not one the remote shows from yet another machine). */
  private own(id: string | null | undefined): id is string {
    return typeof id === 'string' && !id.includes(REMOTE_SEP);
  }

  private receive(message: ServerMessage) {
    switch (message.type) {
      case 'hello':
      case 'workspace': {
        if (message.type === 'hello') {
          if (message.workspace.instance !== this.instance) this.remoteSeq = 0;
          this.instance = message.workspace.instance;
          if (!this.online) {
            const first = this.since === null && !this.refs.length;
            this.online = true;
            this.since = new Date().toISOString();
            this.error = null;
            this.system(`${this.name} ${first ? 'connected' : 'is back online'} (${this.url})`, 'success');
          }
        }
        const refs = message.workspace.projects
          .filter((p) => this.own(p.id) && !p.machine)
          .map((p): ProjectRef => ({
            id: this.localId(p.id),
            name: p.name,
            root: p.root,
            worktreeOf: p.worktreeOf ? this.localId(p.worktreeOf) : null,
            source: 'remote',
            machine: this.name,
          }));
        const ids = new Set(refs.map((r) => r.id));
        for (const map of [this.summaries, this.waiting, this.snapshots]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
        this.refs = refs;
        this.save();
        this.hooks.changed();
        return;
      }
      case 'summary': {
        if (!this.own(message.summary.id)) return;
        const summary: ProjectSummary = { ...message.summary, id: this.localId(message.summary.id) };
        this.summaries.set(summary.id, summary);
        this.save();
        this.hooks.emit({ type: 'summary', summary });
        return;
      }
      case 'waiting': {
        if (!this.own(message.project)) return;
        const project = this.localId(message.project);
        this.waiting.set(project, message.items);
        this.save();
        this.hooks.emit({ type: 'waiting', project, items: message.items });
        return;
      }
      case 'log': {
        const fresh = message.events.filter((e) => message.reset || e.seq > this.remoteSeq);
        for (const e of message.events) this.remoteSeq = Math.max(this.remoteSeq, e.seq);
        this.push(
          fresh
            .filter((e) => e.project === null || this.own(e.project))
            .map((e) => ({
              ...e,
              seq: this.hooks.seq(),
              project: e.project === null ? null : this.localId(e.project),
              text: e.project === null ? `${this.name}: ${e.text}` : e.text,
            })),
        );
        return;
      }
      case 'attention': {
        const items: AttentionItem[] = message.items.filter((i) => this.own(i.project)).map((i) => ({ ...i, project: this.localId(i.project), projectName: `${i.projectName} (${this.name})` }));
        if (items.length) this.hooks.emit({ type: 'attention', items });
        return;
      }
      case 'snapshot':
        return;
    }
  }

  private file(): string | null {
    return this.hooks.cacheDir ? join(this.hooks.cacheDir, `remote-${this.name}.json`) : null;
  }

  private load() {
    const file = this.file();
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as Saved;
      if (saved.url !== this.url) return;
      this.refs = saved.refs.filter((r) => this.remoteId(r.id) !== null);
      for (const s of saved.summaries) this.summaries.set(s.id, s);
      for (const [id, items] of saved.waiting) this.waiting.set(id, items);
      this.since = saved.since;
      this.error = 'not reached yet since the dashboard started';
    } catch {}
  }

  private save() {
    if (!this.file() || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), SAVE_AFTER_MS);
    this.saveTimer.unref?.();
  }

  private flush() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const file = this.file();
    if (!file || !this.hooks.cacheDir) return;
    const saved: Saved = {
      url: this.url,
      // Offline since when we last heard of it: the moment it went, or now when it is still online.
      since: this.online ? new Date().toISOString() : this.since,
      refs: this.refs,
      summaries: this.projectSummaries(),
      waiting: [...this.waiting],
    };
    try {
      mkdirSync(this.hooks.cacheDir, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(saved));
      renameSync(`${file}.tmp`, file);
    } catch {}
  }
}
