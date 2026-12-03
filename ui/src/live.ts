import { useEffect, useState, useSyncExternalStore } from 'react';
import type { AttentionItem, LogEvent, ProjectSummary, ServerMessage, Snapshot, WaitingItem, WorkspaceInfo } from '../shared/types.ts';

const LOG_KEEP = 8000;

export interface LiveState {
  workspace: WorkspaceInfo | null;
  /** A small summary of every project, by id. */
  summaries: Record<string, ProjectSummary>;
  /** Waiting and stopped tasks of every project, by id. */
  waiting: Record<string, WaitingItem[]>;
  /** The project whose full snapshot this client receives (the selected one). */
  focus: string | null;
  /** The full snapshot of `focus`, once it came. */
  snapshot: Snapshot | null;
  log: LogEvent[];
  connected: boolean;
  /** seq of the newest event when the live log was last looked at. */
  seenSeq: number;
  /** Tasks that started to need you, newest last, until dismissed. */
  toasts: (AttentionItem & { id: number })[];
  /** The outcome of an action of the user (a removed queue), until dismissed. */
  flash: { title: string; text: string; command?: string } | null;
}

let state: LiveState = { workspace: null, summaries: {}, waiting: {}, focus: null, snapshot: null, log: [], connected: false, seenSeq: 0, toasts: [], flash: null };
let toastId = 0;
const listeners = new Set<() => void>();
let source: EventSource | null = null;
let started = false;

function set(next: Partial<LiveState>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

/** The stream for the current focus; it says which server it talks to and where its log ends, to continue there. */
function connect() {
  source?.close();
  const params = new URLSearchParams();
  if (state.focus) params.set('focus', state.focus);
  if (state.workspace) params.set('instance', state.workspace.instance);
  const last = state.log.at(-1)?.seq;
  if (last) params.set('after', String(last));
  const es = new EventSource(`/api/events?${params}`);
  source = es;
  es.onopen = () => set({ connected: true });
  es.onerror = () => {
    // EventSource reconnects by itself, but with the old ?after; a fresh connect asks from the real end.
    set({ connected: false });
    if (es.readyState === EventSource.CLOSED && source === es) setTimeout(() => source === es && connect(), 2000);
  };
  es.onmessage = (message) => {
    if (source !== es) return;
    receive(JSON.parse(message.data) as ServerMessage);
  };
}

function receive(data: ServerMessage) {
  switch (data.type) {
    case 'hello':
    case 'workspace': {
      const ids = new Set(data.workspace.projects.map((p) => p.id));
      const keep = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([id]) => ids.has(id)));
      // Another server (a restart): what we knew of the old one is gone.
      const restarted = data.type === 'hello' && state.workspace !== null && state.workspace.instance !== data.workspace.instance;
      set({
        workspace: data.workspace,
        summaries: restarted ? {} : keep(state.summaries),
        waiting: restarted ? {} : keep(state.waiting),
      });
      return;
    }
    case 'summary':
      set({ summaries: { ...state.summaries, [data.summary.id]: data.summary } });
      return;
    case 'waiting':
      set({ waiting: { ...state.waiting, [data.project]: data.items } });
      return;
    case 'snapshot':
      if (data.project === state.focus) set({ snapshot: data.snapshot });
      return;
    case 'attention':
      set({ toasts: [...state.toasts, ...data.items.map((i) => ({ ...i, id: ++toastId }))].slice(-6) });
      return;
    case 'log': {
      if (data.reset) {
        const seenSeq = state.log.length ? state.seenSeq : (data.events.at(-1)?.seq ?? 0);
        set({ log: data.events.slice(-LOG_KEEP), seenSeq: Math.min(seenSeq, data.events.at(-1)?.seq ?? 0) });
        return;
      }
      const last = state.log.at(-1)?.seq ?? 0;
      const added = data.events.filter((e) => e.seq > last);
      if (added.length) set({ log: [...state.log, ...added].slice(-LOG_KEEP) });
      return;
    }
  }
}

/** Look at another project: its full snapshot replaces the one we had (the stream continues where it was). */
export function setFocus(id: string | null) {
  if (id === state.focus && started) return;
  set({ focus: id, snapshot: id === state.focus ? state.snapshot : null });
  started = true;
  connect();
}

/** The project API of the project in focus (the snapshot shown). */
export function projectApi(path: string): string {
  return `/api/p/${encodeURIComponent(state.focus ?? '')}/${path}`;
}

export function setFlash(flash: LiveState['flash']) {
  set({ flash });
}

export function dismissToast(id: number | 'all') {
  set({ toasts: id === 'all' ? [] : state.toasts.filter((t) => t.id !== id) });
}

export function markLogSeen() {
  const seq = state.log.at(-1)?.seq ?? 0;
  if (seq !== state.seenSeq) set({ seenSeq: seq });
}

export function useLive(): LiveState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Re-renders every `ms`, for "5 s ago" labels. */
export function useNow(ms = 5000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

let session: Promise<{ token: string | null; writable: boolean }> | null = null;

/** The session token for the write actions (removing a queue, closing a user task); fetched once. */
export function getSession() {
  session ??= getJson<{ token: string | null; writable: boolean }>('/api/session').catch(() => ({ token: null, writable: false }));
  return session;
}

export interface RemoveResult {
  commit: string | null;
  trashed: string | null;
  files: number;
}

/** `unfinished`: the user confirmed removing a queue with open work (the server refuses that without it). */
export async function removeQueue(name: string, unfinished = false): Promise<RemoveResult> {
  const { token } = await getSession();
  if (!token) throw new Error('the dashboard runs read-only');
  const res = await fetch(projectApi(`queues/${encodeURIComponent(name)}/remove`), {
    method: 'POST',
    headers: { 'x-vk-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(unfinished ? { unfinished: true } : {}),
  });
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as RemoveResult;
}

export interface CloseResult {
  id: string;
  commit: string | null;
  why: string | null;
}

/** Sets a waiting user task to done; `outcome` replaces its note. `project`: another project than the one in focus. */
export async function closeTask(queue: string, id: string, outcome: string, project?: string): Promise<CloseResult> {
  const { token } = await getSession();
  if (!token) throw new Error('the dashboard runs read-only');
  const path = `queues/${encodeURIComponent(queue)}/tasks/${encodeURIComponent(id)}/done`;
  const res = await fetch(project ? `/api/p/${encodeURIComponent(project)}/${path}` : projectApi(path), {
    method: 'POST',
    headers: { 'x-vk-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(outcome.trim() ? { outcome: outcome.trim() } : {}),
  });
  const body = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as CloseResult;
}

export async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({ error: res.statusText }))).error ?? res.statusText);
  return res.json() as Promise<T>;
}

export function useFetch<T>(url: string | null, refreshKey: unknown = null): { data: T | null; error: string | null; loading: boolean } {
  const [result, setResult] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: Boolean(url) });
  useEffect(() => {
    if (!url) {
      setResult({ data: null, error: null, loading: false });
      return;
    }
    let live = true;
    setResult((r) => ({ ...r, loading: true }));
    getJson<T>(url).then(
      (data) => live && setResult({ data, error: null, loading: false }),
      (error: Error) => live && setResult({ data: null, error: error.message, loading: false }),
    );
    return () => {
      live = false;
    };
  }, [url, refreshKey]);
  return result;
}
