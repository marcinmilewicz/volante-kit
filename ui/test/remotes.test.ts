import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { type App, createApp } from '../server/app.ts';
import { projectSlug, readWorkspaceFile } from '../server/registry.ts';
import type { ServerMessage, Snapshot, WorkspaceInfo } from '../shared/types.ts';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), `vk-remote-${prefix}-`)));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

const STATE = `format: 3
tasks:
  - id: T01-01
    title: Login form
    spec: 01-login.md
    depends_on: []
    status: todo
  - id: T01-02
    kind: decision
    title: Remember-me duration
    status: waiting
`;

function makeRepo(name: string): string {
  const dir = join(temp(name), name);
  mkdirSync(join(dir, 'docs/specs/auth'), { recursive: true });
  mkdirSync(join(dir, '.volante-kit'), { recursive: true });
  writeFileSync(join(dir, '.volante-kit/config.json'), JSON.stringify({ format: 3, queue: { root: 'docs/specs', example: 'auth' }, commit: { example: 'feat: x (<id>)' } }));
  writeFileSync(join(dir, 'docs/specs/auth/state.yaml'), STATE);
  writeFileSync(join(dir, 'docs/specs/auth/01-login.md'), '# Login\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'queue');
  return dir;
}

async function serve(app: App): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function until<T>(what: string, get: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await get();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The first message of an event stream that `pick` accepts. */
async function firstMessage(url: string, pick: (m: ServerMessage) => boolean): Promise<ServerMessage> {
  const ctl = new AbortController();
  const res = await fetch(url, { signal: ctl.signal });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const data = buffer.slice(0, end).replace(/^data: /, '');
        buffer = buffer.slice(end + 2);
        if (!data.startsWith('{')) continue;
        const message = JSON.parse(data) as ServerMessage;
        if (pick(message)) return message;
      }
    }
    throw new Error('the stream ended');
  } finally {
    ctl.abort();
  }
}

describe('remotes in ui.json', () => {
  test('a name and the address of a dashboard, every problem reported', () => {
    const dir = temp('cfg');
    const path = join(dir, 'ui.json');
    writeFileSync(path, JSON.stringify({
      remotes: [
        { name: 'mac', url: 'https://mac.tail0.ts.net:4317/' },
        { name: 'Mac Book', url: 'https://x' },
        { name: 'box', url: 'ftp://box' },
        { name: 'box2', url: 'https://box/api' },
        { name: 'mac', url: 'https://other' },
      ],
    }));
    const { file, errors } = readWorkspaceFile(path, '/home/me');
    assert.deepEqual(file.remotes, [{ name: 'mac', url: 'https://mac.tail0.ts.net:4317' }]);
    assert.equal(errors.length, 4, errors.join('\n'));
    assert.match(errors.join('\n'), /listed twice/);
  });
});

describe('another machine\'s dashboard', () => {
  const cache = temp('cache');
  const macRepo = makeRepo('trackly');
  const homeRepo = makeRepo('maker');
  const macId = projectSlug(basename(macRepo));
  const remoteId = `mac:${macId}`;
  const cfg = join(temp('home'), 'ui.json');
  let mac: App;
  let macServer: Server;
  let home: App;
  let homeServer: Server;
  let homePort = 0;
  const opts = { tmpBase: '/nonexistent-tmp', notify: false as const, opencode: null };
  const get = async (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${homePort}${path}`, init);
  const info = async () => ((await (await get('/api/workspace')).json()) as { workspace: WorkspaceInfo; summaries: { id: string }[] });

  after(() => {
    home?.close();
    homeServer?.close();
    mac?.close();
    macServer?.close();
  });

  test('its projects are listed with the machine, their summaries and snapshots come through', async () => {
    mac = createApp({ ...opts, repos: [macRepo], configFile: null });
    const m = await serve(mac);
    macServer = m.server;
    writeFileSync(cfg, JSON.stringify({ remotes: [{ name: 'mac', url: `http://127.0.0.1:${m.port}` }] }));
    home = createApp({ ...opts, repos: [homeRepo], configFile: cfg, cacheDir: cache });
    const h = await serve(home);
    homeServer = h.server;
    homePort = h.port;

    const ws = await until('the remote project', async () => {
      const i = await info();
      return i.workspace.projects.some((p) => p.id === remoteId) && i.summaries.some((s) => s.id === remoteId) && i;
    });
    const ref = ws.workspace.projects.find((p) => p.id === remoteId)!;
    assert.equal(ref.machine, 'mac');
    assert.equal(ref.source, 'remote');
    assert.equal(ws.workspace.projects.find((p) => p.root === homeRepo)?.machine, null);
    assert.deepEqual(ws.workspace.remotes.map((r) => [r.name, r.online]), [['mac', true]]);

    // The project API goes to the remote dashboard.
    const snap = (await (await get(`/api/p/${encodeURIComponent(remoteId)}/snapshot`)).json()) as Snapshot;
    assert.equal(snap.queues[0]?.name, 'auth');
    const spec = await get(`/api/p/${encodeURIComponent(remoteId)}/spec?queue=auth&file=01-login.md`);
    assert.equal(spec.status, 200);
    assert.equal(((await spec.json()) as { text: string }).text, '# Login\n');
    assert.equal((await get(`/api/p/${encodeURIComponent(remoteId)}/spec?queue=..&file=state.yaml`)).status, 404);
    assert.equal((await get(`/api/p/${encodeURIComponent('mac:nope')}/snapshot`)).status, 404);

    // A client looking at the remote project gets its full snapshot over this server's stream.
    const message = await firstMessage(`http://127.0.0.1:${homePort}/api/events?focus=${encodeURIComponent(remoteId)}`, (m) => m.type === 'snapshot');
    assert.equal(message.type === 'snapshot' && message.project, remoteId);

    // Its waiting tasks and its log, under this server's ids and sequence numbers.
    const all = (await (await get('/api/workspace')).json()) as { waiting: { project: string; items: { id: string }[] }[] };
    assert.deepEqual(all.waiting.find((w) => w.project === remoteId)?.items.map((i) => i.id), ['T01-02']);
    const log = home.workspace.events(0);
    assert.ok(log.some((e) => e.project === remoteId), 'the remote project\'s events are in the log');
    assert.equal(new Set(log.map((e) => e.seq)).size, log.length, 'one sequence for all events');
  });

  test('a removal needs this dashboard\'s token, then goes to the remote with its own', async () => {
    const path = `/api/p/${encodeURIComponent(remoteId)}/queues/auth/remove`;
    const origin = `http://localhost:${homePort}`;
    assert.equal((await get(path, { method: 'POST', headers: { origin, 'x-vk-token': 'wrong' }, body: '{}' })).status, 403);
    const res = await get(path, { method: 'POST', headers: { origin, 'x-vk-token': home.token, 'content-type': 'application/json' }, body: '{}' });
    // The remote checked it with its token: the queue is unfinished, so it refuses with its own reason.
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /unfinished|not finished|open/i);
  });

  test('the machine gone: its projects stay with what was last known, also after a restart', async () => {
    mac.close();
    macServer.close();
    const ws = await until('the remote offline', async () => {
      const i = await info();
      return i.workspace.remotes[0]?.online === false && i;
    });
    assert.ok(ws.workspace.projects.some((p) => p.id === remoteId), 'still listed');
    assert.ok(ws.summaries.some((s) => s.id === remoteId), 'its last summary stays');
    assert.ok(ws.workspace.remotes[0]?.since);
    assert.equal((await get(`/api/p/${encodeURIComponent(remoteId)}/spec?queue=auth&file=01-login.md`)).status, 503);

    home.close();
    homeServer.close();
    home = createApp({ ...opts, repos: [homeRepo], configFile: cfg, cacheDir: cache });
    homeServer = (await serve(home)).server;
    await home.ready;
    const again = home.workspace.info();
    assert.ok(again.projects.some((p) => p.id === remoteId && p.machine === 'mac'), 'known from the cache');
    assert.equal(again.remotes[0]?.online, false);
    assert.ok(home.workspace.summaries().some((s) => s.id === remoteId));
  });

  test('the machine back (woken up): it is followed again, without a restart here', async () => {
    const port = Number(new URL(home.workspace.info().remotes[0]!.url).port);
    mac = createApp({ ...opts, repos: [macRepo], configFile: null });
    macServer = createServer((req, res) => mac.handle(req, res));
    await new Promise<void>((resolve) => macServer.listen(port, '127.0.0.1', resolve));
    await until('the remote online again', () => home.workspace.info().remotes[0]?.online, 10_000);
    assert.ok(home.workspace.events(0).some((e) => /mac (connected|is back online)/.test(e.text)));
  });
});
