// The HTTP side: a JSON API, a server-sent event stream and (when built) the static app, over every project of the
// workspace (workspace.ts). A project's endpoints are /api/p/<id>/...; the event stream carries a small summary of every
// project and the full snapshot of the one the client looks at (?focus=<id>).
// The server listens on 127.0.0.1 only and answers only requests addressed to localhost (or a name given with
// --allow-host), so a web page on another origin cannot reach it through DNS rebinding. Everything is read-only except two actions: removing a queue (a
// localhost Origin and the session token from /api/session - a header another origin cannot set without a CORS
// preflight this server never answers; `readOnly` turns it off) and adding a project to watch (the token, which
// `volante-kit-ui` started in another repo reads from the private server file - see main.ts).
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import type { ServerMessage } from '../shared/types.ts';
import { showCommit } from './git.ts';
import { loadContext, readSpec } from './project.ts';
import { readRunFile } from './runs.ts';
import { Workspace, type WorkspaceOptions } from './workspace.ts';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function hostAllowed(req: IncomingMessage, hosts: Set<string>): boolean {
  const host = (req.headers.host ?? '').toLowerCase();
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return hosts.has(name ?? '');
}

const WRITES = 'only GET, and POST /api/p/<project>/queues/<name>/remove or /api/p/<project>/queues/<name>/tasks/<id>/done';

/** A request from a page of this dashboard: a localhost (or allowed) Origin (browsers always send one with a POST). */
function originAllowed(req: IncomingMessage, hosts: Set<string>): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const { hostname } = new URL(origin);
    return hosts.has(hostname) || hosts.has(`[${hostname}]`);
  } catch {
    return false;
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export interface App {
  workspace: Workspace;
  /** Resolves when the first scan is done and its projects are read (tests; the server answers before that). */
  ready: Promise<void>;
  /** Handles /api/*; for anything else calls `next` (Vite in dev) or serves the built app. */
  handle(req: IncomingMessage, res: ServerResponse, next?: () => void): void;
  close(): void;
  /** The session token (also written for `volante-kit-ui` started elsewhere to add its repo to this server). */
  token: string;
}

export interface AppOptions extends WorkspaceOptions {
  staticDir?: string;
  readOnly?: boolean;
  /**
   * Host names answered besides localhost (--allow-host), e.g. the machine's Tailscale name behind `tailscale serve`.
   * Only names you trust: a page served from such a name can read the dashboard and remove queues.
   */
  allowHosts?: string[];
  /** Start the timers (default true; tests drive ticks themselves when false). */
  autostart?: boolean;
}

/** A project id; `<remote>:<id>` for a project of another machine's dashboard (remotes.ts). */
const PROJECT_ID = /^[A-Za-z0-9._@:-]+$/;

/** Reads a small JSON body; null when it is not JSON. */
function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve(null);
      }
    });
  });
}

export function createApp({ staticDir, readOnly = false, autostart = true, allowHosts = [], ...options }: AppOptions = {}): App {
  const hosts = new Set([...LOCAL_HOSTS, ...allowHosts.map((h) => h.toLowerCase())]);
  const workspace = new Workspace(options);
  const token = randomBytes(24).toString('hex');
  if (autostart) workspace.start();
  const clients = new Set<ServerResponse>();

  function sse(req: IncomingMessage, res: ServerResponse, url: URL) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (message: ServerMessage) => res.write(`data: ${JSON.stringify(message)}\n\n`);
    // The project this client looks at: only its full snapshot is sent. Switching projects reconnects with
    // ?after=<last seq>&instance=<id>, so the log continues instead of being sent again.
    const focus = url.searchParams.get('focus');
    const after = Number(url.searchParams.get('after')) || 0;
    const sameServer = url.searchParams.get('instance') === workspace.instance;
    send({ type: 'hello', workspace: workspace.info() });
    for (const summary of workspace.summaries()) send({ type: 'summary', summary });
    for (const { project, items } of workspace.waiting()) send({ type: 'waiting', project, items });
    const snapshot = focus ? workspace.snapshot(focus) : null;
    if (focus && snapshot) send({ type: 'snapshot', project: focus, snapshot });
    send(sameServer ? { type: 'log', events: workspace.events(after, 5000) } : { type: 'log', events: workspace.events(0, 2000), reset: true });
    const unsubscribe = workspace.subscribe((message) => {
      if (message.type === 'snapshot' && message.project !== focus) return;
      send(message);
    });
    // A project of another machine: its snapshot is followed only while someone looks at it.
    const release = focus ? workspace.focus(focus) : () => {};
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    clients.add(res);
    req.on('close', () => {
      clearInterval(ping);
      release();
      unsubscribe();
      clients.delete(res);
    });
  }

  function serveStatic(pathname: string, res: ServerResponse): boolean {
    if (!staticDir || !existsSync(staticDir)) return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return false;
    }
    const rel = normalize(decoded).replace(/^([/\\])+/, '');
    let file = join(staticDir, rel);
    if (!file.startsWith(staticDir + sep) && file !== staticDir) return false;
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(staticDir, 'index.html');
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': file.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable',
    });
    createReadStream(file).pipe(res);
    return true;
  }

  /** A write: a localhost Origin when the request has one (a browser always sends it with a POST), and the token. */
  const writeAllowed = (req: IncomingMessage) => (req.headers.origin === undefined || originAllowed(req, hosts)) && req.headers['x-vk-token'] === token;

  /** The project API: /api/p/<id>/<what>. */
  function project(req: IncomingMessage, res: ServerResponse, url: URL, id: string, rest: string) {
    const remote = workspace.remoteOf(id);
    if (remote) return proxy(req, res, url, id, rest, remote);
    const hub = workspace.hub(id);
    if (!hub) return json(res, 404, { error: workspace.projects().some((p) => p.id === id) ? 'the project is still being read' : `no project ${id}` });
    const root = hub.root;
    const q = (key: string) => url.searchParams.get(key) ?? '';
    const removal = rest.match(/^queues\/([A-Za-z0-9._-]+)\/remove$/);
    if (removal && req.method === 'POST') {
      if (readOnly) return json(res, 403, { error: 'the dashboard runs read-only (--read-only)' });
      if (!originAllowed(req, hosts) || req.headers['x-vk-token'] !== token) return json(res, 403, { error: 'not from this dashboard' });
      const name = removal[1] ?? '';
      // The body: {} for a finished queue, {"unfinished": true} once the user confirmed dropping open work.
      void readBody(req).then((body) => {
        if (body === null) return json(res, 400, { error: 'the body must be JSON' });
        const unfinished = (body as { unfinished?: unknown }).unfinished === true;
        hub.removeQueue(name, { unfinished }).then(
          (removed) => json(res, 200, removed),
          (error: Error) => json(res, 409, { error: error.message }),
        );
      });
      return;
    }
    const closing = rest.match(/^queues\/([A-Za-z0-9._-]+)\/tasks\/([A-Za-z0-9._-]+)\/done$/);
    if (closing && req.method === 'POST') {
      if (readOnly) return json(res, 403, { error: 'the dashboard runs read-only (--read-only)' });
      if (!originAllowed(req, hosts) || req.headers['x-vk-token'] !== token) return json(res, 403, { error: 'not from this dashboard' });
      // The body: {} or {"outcome": "<what you decided, did or saw>"} - it replaces the note.
      void readBody(req).then((body) => {
        if (body === null) return json(res, 400, { error: 'the body must be JSON' });
        const outcome = (body as { outcome?: unknown }).outcome;
        if (outcome !== undefined && typeof outcome !== 'string') return json(res, 400, { error: 'outcome must be a string' });
        hub.closeTask(closing[1] ?? '', closing[2] ?? '', { outcome }).then(
          (closed) => json(res, 200, closed),
          (error: Error) => json(res, 409, { error: error.message }),
        );
      });
      return;
    }
    if (req.method !== 'GET') return json(res, 405, { error: WRITES });
    switch (rest) {
      case 'snapshot':
        return json(res, 200, hub.snapshot);
      case 'spec': {
        const text = readSpec(loadContext(root), q('queue'), q('file'));
        return text === null ? json(res, 404, { error: 'no such spec' }) : json(res, 200, { text });
      }
      case 'commit': {
        const commit = showCommit(root, q('hash'));
        return commit ? json(res, 200, commit) : json(res, 404, { error: 'no such commit' });
      }
      case 'run-file': {
        const file = readRunFile(hub.snapshot.runs, q('dir'), q('file'));
        return file ? json(res, 200, file) : json(res, 404, { error: 'no such log' });
      }
      default:
        return json(res, 404, { error: 'unknown endpoint' });
    }
  }

  /** The project API of a project on another machine: the same checks here, the answer from its dashboard. */
  function proxy(req: IncomingMessage, res: ServerResponse, url: URL, id: string, rest: string, remote: NonNullable<ReturnType<Workspace['remoteOf']>>) {
    if (!remote.has(id)) return json(res, 404, { error: `no project ${id}` });
    const write = /^queues\/[A-Za-z0-9._-]+\/(remove|tasks\/[A-Za-z0-9._-]+\/done)$/.test(rest);
    if (write && req.method === 'POST') {
      if (readOnly) return json(res, 403, { error: 'the dashboard runs read-only (--read-only)' });
      if (!originAllowed(req, hosts) || req.headers['x-vk-token'] !== token) return json(res, 403, { error: 'not from this dashboard' });
      void readBody(req).then(async (body) => {
        if (body === null) return json(res, 400, { error: 'the body must be JSON' });
        const answer = await remote.request(id, rest, '', 'POST', body);
        json(res, answer.status, answer.body);
      });
      return;
    }
    if (req.method !== 'GET') return json(res, 405, { error: WRITES });
    if (!['snapshot', 'spec', 'commit', 'run-file'].includes(rest)) return json(res, 404, { error: 'unknown endpoint' });
    void remote.request(id, rest, url.search, 'GET', null).then((answer) => json(res, answer.status, answer.body));
  }

  function handle(req: IncomingMessage, res: ServerResponse, next?: () => void) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) {
      if (next) return next();
      if (!hostAllowed(req, hosts)) return json(res, 403, { error: 'only localhost' });
      if (!serveStatic(url.pathname, res)) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('The app is not built: run `npm run build` in volante-kit/ui (or use `npm run dev`).');
      }
      return;
    }
    if (!hostAllowed(req, hosts)) return json(res, 403, { error: 'only localhost' });
    const scoped = url.pathname.match(/^\/api\/p\/([^/]+)\/(.+)$/);
    if (scoped) {
      const id = decodeURIComponent(scoped[1] ?? '');
      if (!PROJECT_ID.test(id)) return json(res, 404, { error: 'no such project' });
      return project(req, res, url, id, scoped[2] ?? '');
    }
    if (url.pathname === '/api/projects' && req.method === 'POST') {
      // `volante-kit-ui` started in another repo adds it here instead of starting a second server.
      if (!writeAllowed(req)) return json(res, 403, { error: 'not from this dashboard' });
      void readBody(req).then(async (body) => {
        const root = (body as { root?: unknown } | null)?.root;
        if (typeof root !== 'string' || !root.startsWith('/')) return json(res, 400, { error: 'the body must be {"root": "<absolute path>"}' });
        try {
          json(res, 200, await workspace.add(root));
        } catch (error) {
          json(res, 409, { error: (error as Error).message });
        }
      });
      return;
    }
    if (req.method !== 'GET') return json(res, 405, { error: 'only GET, and POST for removing a queue or closing a task' });
    switch (url.pathname) {
      case '/api/events':
        return sse(req, res, url);
      case '/api/session':
        // Readable only by a page of this origin (no CORS headers), so only the dashboard learns the token.
        return json(res, 200, { token: readOnly ? null : token, writable: !readOnly });
      case '/api/workspace':
        return json(res, 200, { workspace: workspace.info(), summaries: workspace.summaries(), waiting: workspace.waiting() });
      case '/api/log':
        return json(res, 200, workspace.events(Number(url.searchParams.get('after')) || 0));
      default:
        return json(res, 404, { error: 'unknown endpoint' });
    }
  }

  return {
    workspace,
    ready: workspace.ready,
    token,
    // No request may take the server down: a bad URL or a failing git call ends that request only.
    handle(req, res, next) {
      try {
        handle(req, res, next);
      } catch (error) {
        if (!res.headersSent) json(res, 500, { error: (error as Error).message });
        else res.end();
      }
    },
    close() {
      workspace.stop();
      for (const c of clients) c.end();
    },
  };
}
