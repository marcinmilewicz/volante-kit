import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createApp } from '../server/app.ts';
import { DiskCache } from '../server/cache.ts';
import { OpencodeSource } from '../server/opencode.ts';
import { Registry, discover, excluder, mainOf, readWorkspaceFile } from '../server/registry.ts';
import { treeState, treeStates } from '../server/remove.ts';
import { Workspace } from '../server/workspace.ts';
import { attentionOf, summarize, waitingOf } from '../shared/summary.ts';
import type { ServerMessage, Snapshot } from '../shared/types.ts';

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), `vk-ws-${prefix}-`)));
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

/** A repo with a volante-kit config and one queue `auth`, at `dir` (created). */
function makeRepo(dir: string, state = STATE): string {
  mkdirSync(join(dir, 'docs/specs/auth'), { recursive: true });
  mkdirSync(join(dir, '.volante-kit'), { recursive: true });
  writeFileSync(join(dir, '.volante-kit/config.json'), JSON.stringify({ format: 3, queue: { root: 'docs/specs', example: 'auth' }, commit: { example: 'feat: x (<id>)' } }));
  writeFileSync(join(dir, 'docs/specs/auth/state.yaml'), state);
  writeFileSync(join(dir, 'docs/specs/auth/01-login.md'), '# Login\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'queue');
  return dir;
}

const options = { tmpBase: '/nonexistent-tmp', notify: false as const, opencode: null, configFile: null, autostart: false };

describe('the workspace file', () => {
  test('a closed list of keys, paths absolute or from ~, every problem reported', () => {
    const dir = temp('cfg');
    const path = join(dir, 'ui.json');
    writeFileSync(path, JSON.stringify({ scan: ['~/dev', { path: '/srv/code', depth: 3 }, { path: 'rel' }, { path: '/x', depth: 9 }], repos: ['~/work/x'], exclude: ['~/dev/archive', '~/dev/**/tmp-*'], worktrees: false, colour: 'blue' }));
    const { file, errors } = readWorkspaceFile(path, '/home/me');
    assert.deepEqual(file.scan, [{ path: '/home/me/dev', depth: 2 }, { path: '/srv/code', depth: 3 }]);
    assert.deepEqual(file.repos, ['/home/me/work/x']);
    assert.equal(file.worktrees, false);
    assert.equal(errors.length, 3, errors.join('\n'));
    assert.match(errors.join('\n'), /unknown key "colour"/);
    assert.match(errors.join('\n'), /"rel" must be absolute/);
    assert.match(errors.join('\n'), /depth of scan "\/x"/);
    const skip = excluder(file.exclude);
    assert.equal(skip('/home/me/dev/archive'), true);
    assert.equal(skip('/home/me/dev/archive/old'), true);
    assert.equal(skip('/home/me/dev/archived'), false);
    assert.equal(skip('/home/me/dev/a/tmp-1'), true);
    assert.equal(readWorkspaceFile(join(dir, 'missing.json')).exists, false);
    writeFileSync(path, '{ not json');
    assert.match(readWorkspaceFile(path).errors[0] ?? '', /ui\.json/);
  });
});

describe('finding projects', () => {
  test('a scan finds projects down to its depth, skips dependencies and excluded dirs, adds worktrees', async () => {
    const base = temp('scan');
    const a = makeRepo(join(base, 'a'));
    makeRepo(join(base, 'org', 'b'));
    makeRepo(join(base, 'org', 'deep', 'c'));
    makeRepo(join(base, 'node_modules', 'pkg'));
    makeRepo(join(base, 'archive', 'old'));
    mkdirSync(join(base, 'plain'));
    // A worktree elsewhere is found through its main checkout and listed under it.
    const wt = join(temp('wt'), 'a-feature');
    git(a, 'worktree', 'add', '-q', wt);
    const file = { scan: [{ path: base, depth: 2 }], repos: [], exclude: [join(base, 'archive')], worktrees: true, remotes: [] };
    const { candidates, errors } = await discover({ cli: [], file });
    assert.deepEqual(errors, []);
    const roots = candidates.map((c) => c.root.replace(base, '<base>'));
    assert.deepEqual(roots.filter((r) => r.startsWith('<base>')).sort(), ['<base>/a', '<base>/org/b']);
    const worktree = candidates.find((c) => c.root === realpathSync(wt));
    assert.equal(worktree?.source, 'worktree');
    assert.equal(worktree?.mainRoot, a);
    assert.equal(mainOf(wt), a);
    const without = await discover({ cli: [], file: { ...file, worktrees: false, remotes: [] } });
    assert.equal(without.candidates.length, 2);
  });

  test('ids are names, made unique by the parent directory, and stay put when a namesake turns up later', () => {
    const registry = new Registry();
    const first = registry.refs([{ root: '/w/shop/api', source: 'scan', mainRoot: null }]);
    assert.deepEqual(first.map((r) => r.id), ['api']);
    const later = registry.refs([
      { root: '/w/shop/api', source: 'scan', mainRoot: null },
      { root: '/w/blog/api', source: 'scan', mainRoot: null },
      { root: '/w/blog/api-wt', source: 'worktree', mainRoot: '/w/blog/api' },
    ]);
    assert.deepEqual(later.map((r) => [r.id, r.name, r.worktreeOf]), [
      ['blog-api', 'api', null],
      ['api', 'api', null],
      ['blog-api@api-wt', 'api @ api-wt', 'blog-api'],
    ]);
  });
});

describe('a workspace over two repos', () => {
  test('both are read; the same queue name in each stays apart; events and attention name their project', async () => {
    const shop = makeRepo(join(temp('two'), 'shop'));
    const blog = makeRepo(join(temp('two'), 'blog'));
    const ws = new Workspace({ ...options, repos: [shop, blog], start: blog });
    await ws.ready;
    const info = ws.info();
    assert.deepEqual(info.projects.map((p) => p.id), ['blog', 'shop'], 'the start project first');
    assert.equal(info.home, 'blog');
    assert.deepEqual(ws.summaries().map((s) => [s.id, s.state, s.totals.total, s.totals.waiting]), [['blog', 'ready', 2, 1], ['shop', 'ready', 2, 1]]);
    assert.deepEqual(ws.waiting().map((w) => [w.project, w.items.map((i) => i.id)]), [['blog', ['T01-02']], ['shop', ['T01-02']]]);
    const messages: ServerMessage[] = [];
    ws.subscribe((m) => messages.push(m));
    writeFileSync(join(shop, 'docs/specs/auth/state.yaml'), STATE.replace('status: todo', 'status: blocked'));
    ws.tickAll();
    const attention = messages.flatMap((m) => (m.type === 'attention' ? m.items : []));
    assert.deepEqual(attention.map((i) => `${i.project}/${i.queue}/${i.task}:${i.state}`), ['shop/auth/T01-01:blocked']);
    const summaries = messages.flatMap((m) => (m.type === 'summary' ? [m.summary] : []));
    assert.deepEqual(summaries.map((s) => [s.id, s.totals.stuck]), [['shop', 1]], 'only the changed project sends a new summary');
    const waiting = messages.flatMap((m) => (m.type === 'waiting' ? [m] : []));
    assert.deepEqual(waiting.map((w) => [w.project, w.items.map((i) => `${i.id}:${i.state}`)]), [['shop', ['T01-01:blocked', 'T01-02:waiting']]]);
    const events = ws.events();
    assert.ok(events.some((e) => e.project === 'shop' && /T01-01/.test(e.text)), events.map((e) => `${e.project}: ${e.text}`).join('\n'));
    assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1]!.seq), 'one sequence over all projects');
    assert.equal(new Set(events.map((e) => e.seq)).size, events.length);
    ws.stop();
  });

  test('a quiet project is polled every third tick, a hot one every tick', async () => {
    const quiet = makeRepo(join(temp('pace'), 'quiet'));
    const ws = new Workspace({ ...options, repos: [quiet] });
    await ws.ready;
    const hub = ws.hub('quiet')!;
    let ticks = 0;
    const tick = hub.tick.bind(hub);
    hub.tick = () => {
      ticks += 1;
      tick();
    };
    const now = Date.now() + 10 * 60_000; // long after the start: not hot
    for (let i = 0; i < 9; i++) ws.tick(now);
    assert.equal(ticks, 3);
    ticks = 0;
    for (let i = 0; i < 9; i++) ws.tick(Date.now());
    assert.equal(ticks, 9, 'just read: hot');
    ws.stop();
  });

  test('a project added while the server runs is read; the same one twice is one', async () => {
    const a = makeRepo(join(temp('add'), 'a'));
    const b = makeRepo(join(temp('add'), 'b'));
    const ws = new Workspace({ ...options, repos: [a] });
    await ws.ready;
    const ref = await ws.add(b);
    assert.equal(ref.id, 'b');
    assert.equal((await ws.add(b)).id, 'b');
    await new Promise((r) => setImmediate(r));
    assert.equal(ws.hub('b')?.root, b);
    assert.equal(ws.projects().length, 2);
    ws.stop();
  });

  test('a restart reuses what did not change: task runs and queue checks from the disk cache', async () => {
    const root = makeRepo(join(temp('cache'), 'app'));
    const cacheDir = temp('cachedir');
    const first = new Workspace({ ...options, repos: [root], cacheDir });
    await first.ready;
    const before = first.snapshot('app')!.queues[0]!.lint;
    first.stop();
    const saved = new DiskCache<{ key: string }>(cacheDir, 'checks', root);
    assert.ok(saved.get(join(root, 'docs/specs/auth'))?.key, 'the checks were written on stop');
    const second = new Workspace({ ...options, repos: [root], cacheDir });
    await second.ready;
    assert.deepEqual(second.snapshot('app')!.queues[0]!.lint, before);
    second.stop();
  });
});

describe('the summary of a project', () => {
  test('attention, summary and the waiting list come from the snapshot alone', async () => {
    const root = makeRepo(join(temp('sum'), 'app'), STATE.replace('status: todo', 'status: uncommitted'));
    const ws = new Workspace({ ...options, repos: [root] });
    await ws.ready;
    const snap = ws.snapshot('app') as Snapshot;
    const entries = attentionOf(snap);
    assert.ok(entries.some((e) => e.level === 'red' && e.queue === 'auth' && e.task === 'T01-01'));
    assert.ok(entries.some((e) => e.waiting && e.queue === 'auth'));
    const summary = summarize('app', snap);
    assert.deepEqual([summary.totals.stuck, summary.totals.waiting], [1, 1]);
    assert.deepEqual(waitingOf(snap).map((w) => `${w.queue}/${w.id}:${w.state}`), ['auth/T01-01:uncommitted', 'auth/T01-02:waiting']);
    ws.stop();
  });
});

describe('queue directories in one git call', () => {
  test('tracked and dirty per directory, the same as asking for each', () => {
    const root = makeRepo(join(temp('trees'), 'app'));
    mkdirSync(join(root, 'docs/specs/local'));
    writeFileSync(join(root, 'docs/specs/local/state.yaml'), STATE);
    appendFileSync(join(root, 'docs/specs/auth/01-login.md'), 'more\n');
    const batch = treeStates(root, 'docs/specs');
    for (const dir of ['docs/specs/auth', 'docs/specs/local', 'docs/specs/none']) {
      const one = treeState(root, dir);
      assert.deepEqual([batch(dir).tracked, batch(dir).dirty.length], [one.tracked, one.dirty.length], dir);
    }
    assert.deepEqual(batch('docs/specs/auth').dirty, [' M docs/specs/auth/01-login.md']);
    assert.equal(batch('docs/specs/local').tracked, false);
  });
});

describe('opencode for many projects', () => {
  test('a session belongs to the deepest project root it is in', () => {
    const source = new OpencodeSource(null);
    source.roots = ['/w/app', '/w/app/.wt/feature', '/w/other'];
    assert.equal(source.belongs('/w/app/src', '/w/app'), true);
    assert.equal(source.belongs('/w/app/.wt/feature/src', '/w/app'), false);
    assert.equal(source.belongs('/w/app/.wt/feature/src', '/w/app/.wt/feature'), true);
    assert.equal(source.belongs('/w/application', '/w/app'), false);
  });
});

/** Reads server-sent events until `done` says so (or the time is up). */
async function readEvents(url: string, done: (messages: ServerMessage[]) => boolean, ms = 8000): Promise<ServerMessage[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const messages: ServerMessage[] = [];
  try {
    const res = await fetch(url, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!done(messages)) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buffer += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (chunk.startsWith('data: ')) messages.push(JSON.parse(chunk.slice(6)));
      }
    }
  } catch (error) {
    if ((error as Error).name !== 'AbortError') throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return messages;
}

describe('the event stream', () => {
  test('summaries of all projects, the full snapshot of the one in focus only; a reconnect continues the log', async () => {
    const shop = makeRepo(join(temp('sse'), 'shop'));
    const blog = makeRepo(join(temp('sse'), 'blog'));
    const app = createApp({ ...options, repos: [shop, blog] });
    await app.ready;
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const first = await readEvents(`${base}/api/events?focus=shop`, (m) => m.some((x) => x.type === 'log'));
    const hello = first.find((m) => m.type === 'hello');
    assert.ok(hello && hello.type === 'hello');
    const instance = hello.workspace.instance;
    assert.deepEqual(first.filter((m) => m.type === 'summary').map((m) => m.type === 'summary' && m.summary.id).sort(), ['blog', 'shop']);
    assert.deepEqual(first.filter((m) => m.type === 'waiting').map((m) => m.type === 'waiting' && m.project).sort(), ['blog', 'shop']);
    assert.deepEqual(first.filter((m) => m.type === 'snapshot').map((m) => m.type === 'snapshot' && m.project), ['shop']);
    const log = first.find((m) => m.type === 'log');
    assert.ok(log?.type === 'log' && log.reset, 'a new client gets the log from the start');
    const lastSeq = log.events.at(-1)?.seq ?? 0;

    // A change in the other project: its summary comes, its snapshot does not.
    const second = readEvents(`${base}/api/events?focus=shop&after=${lastSeq}&instance=${instance}`, (m) => m.some((x) => x.type === 'summary' && x.summary.id === 'blog' && x.summary.totals.stuck === 1));
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(blog, 'docs/specs/auth/state.yaml'), STATE.replace('status: todo', 'status: blocked'));
    app.workspace.tickAll();
    const got = await second;
    const again = got.find((m) => m.type === 'log');
    assert.ok(again?.type === 'log' && !again.reset && again.events.every((e) => e.seq > lastSeq), 'the same server: only newer events');
    assert.ok(got.some((m) => m.type === 'summary' && m.summary.id === 'blog' && m.summary.totals.stuck === 1));
    assert.equal(got.some((m) => m.type === 'snapshot' && m.project === 'blog'), false);

    // Adding a project needs the token; a page of another origin cannot.
    const add = (headers: Record<string, string>, root: string) => fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ root }) });
    const third = makeRepo(join(temp('sse'), 'third'));
    assert.equal((await add({ 'x-vk-token': 'nope' }, third)).status, 403);
    assert.equal((await add({ 'x-vk-token': app.token, origin: 'https://evil.example' }, third)).status, 403);
    const added = await add({ 'x-vk-token': app.token }, third);
    assert.equal(added.status, 200);
    assert.equal(((await added.json()) as { id: string }).id, 'third');
    assert.equal((await add({ 'x-vk-token': app.token }, '/definitely/not/a/repo')).status, 409);
    app.close();
    server.close();
  });
});
