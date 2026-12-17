import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { createApp } from '../server/app.ts';
import { diffQueues } from '../server/diff.ts';
import { Hub } from '../server/hub.ts';
import { buildQueue, loadContext, queueDirs, readAllQueues, transcriptsDir } from '../server/project.ts';
import { readRunFile, runDirs } from '../server/runs.ts';
import { SessionWatcher, describeTool, parseLine, queueOfPrompt } from '../server/sessions.ts';
import type { AttentionItem, Snapshot } from '../shared/types.ts';
import { Notifier, needsYou, notificationText } from '../server/attention.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { COMMIT_GAP_MAX_S, TaskTimer, commitTiming, runOfPrompt, timingsByTask } from '../server/timing.ts';
import { OPENCODE_STALE_MS, OpencodeWatcher, describeOpencodeTool, parseMessage } from '../server/opencode.ts';
import { DatabaseSync } from 'node:sqlite';
import { sshSession, tunnelHint } from '../server/remote.ts';
import { projectSlug } from '../server/registry.ts';

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), `vk-ui-${prefix}-`));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

const STATE = `format: 3
tasks:
  - id: T01-01
    title: Login form
    spec: 01-login.md
    depends_on: []
    status: todo
  - id: T01-02
    title: Session cookie
    spec: 01-login.md
    depends_on: [T01-01]
    status: todo
  - id: T01-03
    kind: decision
    title: Remember-me duration
    status: waiting
    note: "Options: 7 / 30 days."
`;
const SPEC = '# Login\n\n## 5. Tasks\n\n### T01-01 Login form\n\nScope: the form.\n\n### T01-02 Session cookie\n\nScope: the cookie.\n';

function makeRepo(): string {
  const root = temp('repo');
  mkdirSync(join(root, 'docs/specs/auth'), { recursive: true });
  mkdirSync(join(root, '.volante-kit'));
  writeFileSync(join(root, '.volante-kit/config.json'), JSON.stringify({ format: 3, queue: { root: 'docs/specs', example: 'auth' }, commit: { example: 'feat: x (<id>)' } }));
  writeFileSync(join(root, 'docs/specs/auth/state.yaml'), STATE);
  writeFileSync(join(root, 'docs/specs/auth/01-login.md'), SPEC);
  git(root, 'init', '-q');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'queue');
  return root;
}

/** The id a repo gets in the dashboard: its directory name. */
const idOf = (root: string) => projectSlug(basename(root));

const line = (entry: object) => `${JSON.stringify(entry)}\n`;

/** An opencode database with the two tables (and the columns) the dashboard reads. */
interface Fixture {
  path: string;
  run: (sql: string, ...params: (string | number | null)[]) => void;
  close: () => void;
}
function opencodeFixture(_root: string): Fixture {
  const path = join(temp('opencode'), 'opencode.db');
  const db = new DatabaseSync(path);
  db.exec(`create table session_v2 (id text primary key, project_id text, parent_id text, directory text not null, title text, model text,
      time_created integer not null, time_updated integer not null, time_archived integer, time_busy integer, time_idle integer, time_suspended integer);
    create table session_message (id text primary key, session_id text not null, type text not null, seq integer not null,
      time_created integer not null, time_updated integer not null, data text not null);`);
  return { path, run: (sql, ...params) => void db.prepare(sql).run(...params), close: () => db.close() };
}
function addSession(db: Fixture, s: { id: string; parent: string | null; directory: string; busy: number; prompt: string; title?: string; updated?: number }) {
  const updated = s.updated ?? Date.now();
  db.run('insert into session_v2 (id, project_id, parent_id, directory, title, model, time_created, time_updated, time_busy) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    s.id, 'p', s.parent, s.directory, s.title ?? s.id, JSON.stringify({ id: 'model-x' }), s.busy, updated, s.busy);
  addMessage(db, s.id, 1, 'user', { text: s.prompt }, s.busy);
}
function addMessage(db: Fixture, session: string, seq: number, type: string, data: object, time = Date.now()) {
  db.run('insert into session_message values (?, ?, ?, ?, ?, ?, ?)', `${session}-${seq}`, session, type, seq, time, time, JSON.stringify(data));
  db.run('update session_v2 set time_updated = max(time_updated, ?) where id = ?', time, session);
}

describe('transcripts', () => {
  test('the transcript directory is the repo path with every other character a dash', () => {
    assert.equal(transcriptsDir('/Users/me/dev/my.repo', '/h'), '/h/.claude/projects/-Users-me-dev-my-repo');
  });

  test('a tool call becomes one line naming what it does', () => {
    assert.equal(describeTool('Edit', { file_path: '/r/src/a.ts' }, '/r'), 'Edit src/a.ts');
    assert.equal(describeTool('Bash', { command: 'npm test', description: 'Run tests' }, '/r'), '$ npm test  # Run tests');
    assert.equal(describeTool('Grep', { pattern: 'foo', path: '/r/lib' }, '/r'), 'Grep foo in lib');
    assert.equal(describeTool('Mystery', {}, '/r'), 'Mystery');
  });

  test('parseLine: tool use, text, prompts, slash commands and tool errors', () => {
    const tool = parseLine(JSON.stringify({ type: 'assistant', timestamp: '2026-11-28T10:00:00Z', message: { model: 'm', content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/r/x.ts' } }] } }), 's', '/r');
    assert.equal(tool.events[0]?.text, 'Read x.ts');
    assert.equal(tool.lastAction, 'Read x.ts');
    assert.equal(tool.model, 'm');
    const prompt = parseLine(JSON.stringify({ type: 'user', message: { content: 'do one run for the queue docs/specs/auth, task T01-02' } }), 's', '/r');
    assert.equal(prompt.prompt, 'do one run for the queue docs/specs/auth, task T01-02');
    const command = parseLine(JSON.stringify({ type: 'user', message: { content: '<command-name>/spec-batch</command-name><command-args>auth 8</command-args>' } }), 's', '/r');
    assert.equal(command.prompt, '/spec-batch auth 8');
    const reminder = parseLine(JSON.stringify({ type: 'user', message: { content: '<system-reminder>x</system-reminder>' } }), 's', '/r');
    assert.equal(reminder.events.length, 0);
    const error = parseLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'boom' }] } }), 's', '/r');
    assert.equal(error.events[0]?.level, 'warn');
    assert.deepEqual(parseLine('not json', 's', '/r').events, []);
  });

  test('queueOfPrompt finds the queue by path, by command, or by name', () => {
    const queues = ['auth', 'billing'];
    assert.equal(queueOfPrompt('the queue docs/specs/auth, task T01-02', 'docs/specs', queues), 'auth');
    assert.equal(queueOfPrompt('/spec-batch billing 8', 'docs/specs', queues), 'billing');
    assert.equal(queueOfPrompt('nothing here', 'docs/specs', queues), null);
  });

  test('SessionWatcher reads appended lines, links subagents to their task and tracks activity', () => {
    const dir = temp('transcripts');
    const main = join(dir, 'sess-1.jsonl');
    writeFileSync(main, line({ type: 'user', timestamp: '2026-11-28T10:00:00Z', message: { content: '/spec-batch auth' } }));
    const watcher = new SessionWatcher(dir, '/r');
    watcher.queues = ['auth'];
    watcher.queueRoot = 'docs/specs';
    const first = watcher.poll();
    assert.equal(first.length, 1);
    assert.equal(watcher.sessions()[0]?.queue, 'auth');

    mkdirSync(join(dir, 'sess-1', 'subagents'), { recursive: true });
    const sub = join(dir, 'sess-1', 'subagents', 'agent-abc.jsonl');
    writeFileSync(sub.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ description: 'Run T01-02' }));
    writeFileSync(sub, line({ type: 'user', timestamp: '2026-11-28T10:01:00Z', message: { content: 'Read the skill and do one run for the queue docs/specs/auth, task T01-02.' } }));
    appendFileSync(sub, line({ type: 'assistant', timestamp: '2026-11-28T10:01:05Z', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/r/src/cookie.ts' } }] } }));
    // A half-written line is not read until it is complete.
    appendFileSync(sub, '{"type":"assistant","timestamp":"2026-11-28T10:01:06Z","message":{"content":[{"type":"text","text":"do');
    const second = watcher.poll();
    assert.deepEqual(second.map((e) => e.text), ['prompt: Read the skill and do one run for the queue docs/specs/auth, task T01-02.', 'Edit src/cookie.ts']);
    assert.equal(second[1]?.task, 'T01-02');
    appendFileSync(sub, 'ne"}]}}\n');
    assert.deepEqual(watcher.poll().map((e) => e.text), ['» done']);

    const s = watcher.sessions().find((x) => x.role === 'subagent');
    assert.equal(s?.task, 'T01-02');
    assert.equal(s?.queue, 'auth');
    assert.equal(s?.parent, 'sess-1');
    assert.equal(s?.active, true);
    assert.equal(s?.description, 'Run T01-02');
    writeFileSync(sub.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ description: 'Run T01-02', finished: true }));
    appendFileSync(sub, line({ type: 'mode' }));
    watcher.poll();
    assert.equal(watcher.sessions().find((x) => x.role === 'subagent')?.active, false);
  });
});

describe('queues', () => {
  test('task states: ready, later, waiting, running, done; next and verification', () => {
    const root = makeRepo();
    const ctx = loadContext(root);
    const dirs = queueDirs(ctx);
    assert.equal(dirs.length, 1);
    const q = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs));
    assert.deepEqual(q.tasks.map((t) => t.state), ['ready', 'later', 'waiting']);
    assert.equal(q.next, 'T01-01');
    assert.deepEqual(q.tasks[1]?.blockedBy, ['T01-01']);
    assert.deepEqual(q.tasks[0]?.unblocks, ['T01-02']);
    assert.deepEqual(q.specs, ['01-login.md']);
    assert.equal(q.counts.waiting, 1);

    const running = buildQueue(ctx, dirs[0]!, new Set(['auth/T01-01']), readAllQueues(dirs));
    assert.equal(running.tasks[0]?.state, 'running');

    writeFileSync(join(dirs[0]!, 'state.yaml'), STATE.replace('status: todo', 'status: done\n    commit: abcdef123'));
    const done = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs));
    assert.equal(done.tasks[0]?.state, 'done');
    assert.equal(done.tasks[0]?.verified, false);
    assert.equal(done.tasks[1]?.state, 'ready');

    const events = diffQueues([q], [done]);
    assert.match(events.map((e) => e.text).join('\n'), /T01-01 todo → done \(commit abcdef123\)/);
  });

  test('a broken state.yaml is reported, not thrown', () => {
    const root = makeRepo();
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), 'format: 3\ntasks:\n  - id: T01-01\n    title: &anchor x\n');
    const ctx = loadContext(root);
    const dirs = queueDirs(ctx);
    const q = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs));
    assert.ok(q.error);
    assert.equal(q.tasks.length, 0);
  });

  test('the hub turns a status change and a commit into log events', () => {
    const root = makeRepo();
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false });
    const seen: string[] = [];
    hub.subscribe((m) => {
      if (m.type === 'log') seen.push(...m.events.map((e) => e.text));
    });
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), STATE.replace('status: todo', 'status: blocked'));
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'feat: x (T01-01)');
    hub.tick();
    assert.ok(seen.some((t) => /^commit [0-9a-f]+ feat: x \(T01-01\)$/.test(t)), seen.join('\n'));
    assert.ok(seen.some((t) => t.startsWith('T01-01 todo → blocked')), seen.join('\n'));
    assert.equal(hub.snapshot.queues[0]?.tasks[0]?.state, 'blocked');
    hub.stop();
  });
});

describe('task timing', () => {
  test('a run prompt names the queue and the task; other prompts are not runs', () => {
    assert.deepEqual(runOfPrompt('Read `.claude/skills/spec-run/SKILL.md` and do one run for the queue `docs/specs/kanaly`, task `T01-02`.'), { queue: 'kanaly', task: 'T01-02' });
    assert.deepEqual(runOfPrompt('Read x and do one run for the queue docs/specs/auth, task T05-01a. This is a run from the loop'), { queue: 'auth', task: 'T05-01a' });
    assert.deepEqual(runOfPrompt('/spec-run auth T01-03'), { queue: 'auth', task: 'T01-03' });
    assert.equal(runOfPrompt('/spec-run auth'), null);
    assert.equal(runOfPrompt('please review T01-02'), null);
  });

  test('runs of a task are summed; a running one counts up from its start', () => {
    const dir = temp('timing');
    const now = Date.now();
    const at = (ms: number) => new Date(ms).toISOString();
    const transcript = (path: string, queue: string, task: string, start: number, end: number) => {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(
        path,
        line({ type: 'user', timestamp: at(start), message: { content: `do one run for the queue docs/specs/${queue}, task ${task}.` } }) +
          line({ type: 'assistant', timestamp: at(end), message: { content: [{ type: 'text', text: 'ok' }] } }),
      );
    };
    // Two finished runs of T01-01 (5 and 3 minutes), long ago; one run of T01-02 still going.
    transcript(join(dir, 's1', 'subagents', 'agent-a.jsonl'), 'auth', 'T01-01', now - 3_600_000, now - 3_300_000);
    writeFileSync(join(dir, 's1', 'subagents', 'agent-a.meta.json'), JSON.stringify({ finished: true }));
    transcript(join(dir, 's1', 'subagents', 'agent-b.jsonl'), 'auth', 'T01-01', now - 3_000_000, now - 2_820_000);
    writeFileSync(join(dir, 's1', 'subagents', 'agent-b.meta.json'), JSON.stringify({ finished: true }));
    transcript(join(dir, 'loop-run.jsonl'), 'auth', 'T01-02', now - 120_000, now - 1_000);
    transcript(join(dir, 'other.jsonl'), 'elsewhere', 'T01-01', now - 60_000, now);
    writeFileSync(join(dir, 'chat.jsonl'), line({ type: 'user', timestamp: at(now), message: { content: 'what does T01-01 do?' } }));

    const timings = timingsByTask(new TaskTimer(dir).runs(now), ['auth'], now);
    const t1 = timings.get('auth/T01-01')!;
    assert.equal(t1.source, 'agent');
    assert.equal(t1.runs.length, 2);
    assert.equal(t1.seconds, 480);
    assert.equal(t1.runningSince, null);
    const t2 = timings.get('auth/T01-02')!;
    assert.equal(t2.runningSince, at(now - 120_000));
    assert.equal(t2.finishedSeconds, 0);
    assert.equal(t2.seconds, 120);
    assert.equal(timings.size, 2, 'a queue of another repo and a chat are not runs');
  });

  test('the commit estimate is used only for a plausible gap', () => {
    assert.equal(commitTiming(1000, 400)?.seconds, 600);
    assert.equal(commitTiming(1000, 400)?.source, 'commits');
    assert.equal(commitTiming(1000, 1000), null);
    assert.equal(commitTiming(COMMIT_GAP_MAX_S + 2, 1), null);
    assert.equal(commitTiming(1000, undefined), null);
  });

  test('a task with a running run is running, and the queue sums its agent time', () => {
    const root = makeRepo();
    const ctx = loadContext(root);
    const dirs = queueDirs(ctx);
    const running = { source: 'agent' as const, seconds: 60, finishedSeconds: 0, runningSince: new Date().toISOString(), runs: [] };
    const done = { source: 'commits' as const, seconds: 300, finishedSeconds: 300, runningSince: null, runs: [] };
    const q = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs), (_q, id) => (id === 'T01-01' ? running : id === 'T01-02' ? done : null));
    assert.equal(q.tasks[0]?.state, 'running');
    assert.deepEqual(q.time, { seconds: 360, tasks: 2, estimated: 1 });
  });
});

describe('notifications', () => {
  const item = (task: string, state: AttentionItem['state'] = 'waiting', queue = 'auth', project = 'app'): AttentionItem => ({ project, projectName: project, queue, task, kind: 'decision', title: `title ${task}`, state, note: null });
  const app = { id: 'app', name: 'app' };

  test('a task needs you when it starts waiting or the agent stops on it - not when it already did', () => {
    const root = makeRepo();
    const ctx = loadContext(root);
    const dirs = queueDirs(ctx);
    const before = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs));
    assert.deepEqual(needsYou([], [before], app).map((i) => i.task), ['T01-03'], 'a new queue: its waiting tasks are new');
    assert.deepEqual(needsYou([before], [before], app), []);
    writeFileSync(
      join(dirs[0]!, 'state.yaml'),
      STATE.replace('status: todo', 'status: blocked') + '  - id: T01-04\n    kind: check\n    title: On a phone\n    status: waiting\n    done_when:\n      - fits\n',
    );
    const after = buildQueue(ctx, dirs[0]!, new Set(), readAllQueues(dirs));
    assert.deepEqual(needsYou([before], [after], app).map((i) => `${i.task}:${i.state}`), ['T01-01:blocked', 'T01-04:waiting']);
  });

  test('one task is named; several become one notification with a count', () => {
    assert.deepEqual(notificationText([item('T01-03')]), { title: 'app · auth: decision waits for you', body: 'T01-03 title T01-03' });
    assert.deepEqual(notificationText([item('T01-01', 'blocked')]).title, 'app · auth: the agent is blocked');
    const many = notificationText([item('T01-01', 'blocked'), ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => item(`T02-0${x}`, 'waiting', 'billing'))]);
    assert.equal(many.title, 'app: 8 tasks wait for you (1 stopped)');
    assert.equal(many.body, 'auth, billing: T01-01, T02-0a, T02-0b, T02-0c, T02-0d, T02-0e +2');
    // Items of several projects: no single project in the title, every queue with its project.
    const mixed = notificationText([item('T01-01', 'waiting', 'auth', 'shop'), item('T03-01', 'waiting', 'auth', 'blog')]);
    assert.equal(mixed.title, '2 tasks wait for you');
    assert.equal(mixed.body, 'shop/auth, blog/auth: T01-01, T03-01');
  });

  test('items close together are sent once, after a quiet moment, with a link to the task', async () => {
    const sent: [string, string, string | null][] = [];
    const notifier = new Notifier((title, body, url) => sent.push([title, body, url]), 30);
    notifier.url = 'http://localhost:4317';
    notifier.add([item('T01-03')]);
    await new Promise((r) => setTimeout(r, 10));
    notifier.add([item('T01-03')]);
    assert.equal(sent.length, 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sent.length, 1, 'the same item twice is one notification');
    assert.equal(sent[0]?.[2], 'http://localhost:4317/#/p/app/queue/auth/T01-03');
    notifier.add([item('T01-04'), item('T01-05')]);
    notifier.flush();
    assert.equal(sent[1]?.[2], 'http://localhost:4317/#/waiting');
    new Notifier(null).add([item('T01-03')]);
  });

  test('the hub notifies when a task starts waiting', () => {
    const root = makeRepo();
    const sent: string[] = [];
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: { via: 'test', send: (title) => sent.push(title) }, notifyQuietMs: 0 });
    const toasts: AttentionItem[] = [];
    hub.subscribe((m) => {
      if (m.type === 'attention') toasts.push(...m.items);
    });
    assert.equal(hub.snapshot.notify, 'test');
    hub.tick();
    assert.equal(toasts.length, 0, 'what waited at the start is not news');
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), STATE.replace('status: todo', 'status: uncommitted'));
    hub.tick();
    assert.deepEqual(toasts.map((t) => `${t.task}:${t.state}`), ['T01-01:uncommitted']);
    hub.stop();
    assert.equal(sent.length, 1, 'one desktop notification, sent when the hub stops at the latest');
    assert.match(sent[0]!, /auth: the commit was rejected$/);
  });
});

describe('removing a queue', () => {
  const DONE = `format: 3
verification:
  status: green
  commit: HEADHASH
  date: 2026-11-28
tasks:
  - id: T01-01
    title: Login form
    spec: 01-login.md
    depends_on: []
    status: done
    date: 2026-11-28
    commit: TASKHASH
`;
  /** A repo whose queue is finished: one task done in its own commit, then a green gate run recorded at HEAD. */
  function finishedRepo(withGates = true): string {
    const root = makeRepo();
    if (withGates) writeFileSync(join(root, '.volante-kit/config.json'), JSON.stringify({ format: 3, queue: { root: 'docs/specs', example: 'auth' }, commit: { example: 'feat: x (<id>)', docs_scope: 'docs(<area>)' }, verify: { gates: [{ name: 'test', run: 'node -e 0' }] } }));
    writeFileSync(join(root, 'src.txt'), 'code\n');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feat: x (T01-01)');
    const task = git(root, 'rev-parse', '--short=9', 'HEAD');
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), DONE.replace('TASKHASH', task).replace('HEADHASH', task));
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'docs(auth): gates green');
    git(root, 'config', 'user.name', 't');
    git(root, 'config', 'user.email', 't@t');
    return root;
  }

  test('a finished, verified, clean queue is finished; an unfinished one says why; a dirty one warns', () => {
    const open = new Hub(makeRepo(), { tmpBase: temp('empty'), notify: false, opencode: null });
    assert.deepEqual(open.snapshot.queues[0]?.removable, { ok: true, finished: false, reason: '3 of 3 tasks are not done', how: 'commit', warnings: [] });
    open.stop();
    const root = finishedRepo();
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false });
    assert.deepEqual(hub.snapshot.queues[0]?.removable, { ok: true, finished: true, reason: 'every task done, gates green', how: 'commit', warnings: [] });
    hub.stop();
    writeFileSync(join(root, 'docs/specs/auth/notes.md'), 'draft');
    const dirty = new Hub(root, { tmpBase: temp('empty'), notify: false });
    const removable = dirty.snapshot.queues[0]!.removable;
    assert.equal(removable.ok, true);
    assert.equal(removable.finished, false);
    assert.match(removable.reason, /uncommitted changes .* system trash/);
    assert.equal(removable.warnings?.length, 1);
    dirty.stop();
    rmSync(join(root, 'docs/specs/auth/notes.md'));
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), DONE.replace('green', 'red').replace(/HEADHASH|TASKHASH/g, 'abcdef123'));
    git(root, 'commit', '-qam', 'docs(auth): gates red');
    const red = new Hub(root, { tmpBase: temp('empty'), notify: false });
    assert.match(red.snapshot.queues[0]!.removable.reason, /gates are red/);
    assert.equal(red.snapshot.queues[0]!.removable.finished, false);
    red.stop();
  });

  test('an unfinished queue goes only when asked explicitly, in a commit that says it was unfinished', async () => {
    const root = makeRepo();
    git(root, 'config', 'user.name', 't');
    git(root, 'config', 'user.email', 't@t');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, trash: null, opencode: null });
    await assert.rejects(hub.removeQueue('auth'), /auth is not finished \(3 of 3 tasks are not done\)/);
    assert.ok(existsSync(join(root, 'docs/specs/auth/state.yaml')));
    const removed = await hub.removeQueue('auth', { unfinished: true });
    assert.ok(removed.commit);
    assert.equal(existsSync(join(root, 'docs/specs/auth')), false);
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'docs(auth): remove the unfinished queue auth (0 of 3 tasks done)');
    hub.stop();
  });

  test('a queue an agent works on can go only with the explicit flag, with a warning', () => {
    const root = makeRepo();
    const db = opencodeFixture(root);
    addSession(db, { id: 'ses_sub', parent: null, directory: root, busy: Date.now() - 5000, prompt: 'Do one run for the queue `docs/specs/auth`, task `T01-01`.' });
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, opencode: db.path });
    const removable = hub.snapshot.queues[0]!.removable;
    assert.equal(removable.ok, true);
    assert.equal(removable.finished, false);
    assert.deepEqual(removable.warnings, ['an agent is working on it (T01-01) - stop it first, or it may write files back']);
    hub.stop();
  });

  test('a tracked queue with uncommitted changes: the directory goes to the trash whole, git records the removal', async () => {
    const root = finishedRepo();
    writeFileSync(join(root, 'docs/specs/auth/notes.md'), 'draft');
    writeFileSync(join(root, 'docs/specs/auth/01-login.md'), 'edited');
    const trash = temp('trash');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, trash });
    await assert.rejects(hub.removeQueue('auth'), /not finished .*uncommitted changes/);
    const removed = await hub.removeQueue('auth', { unfinished: true });
    assert.ok(removed.commit);
    assert.equal(existsSync(join(root, 'docs/specs/auth')), false);
    assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['docs/specs/auth/01-login.md', 'docs/specs/auth/state.yaml']);
    assert.equal(git(root, 'status', '--porcelain'), '');
    const kept = readdirSync(trash);
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(join(trash, kept[0]!, 'notes.md'), 'utf8'), 'draft');
    assert.equal(readFileSync(join(trash, kept[0]!, '01-login.md'), 'utf8'), 'edited');
    assert.equal(removed.trashed, join(trash, kept[0]!));
    hub.stop();
    // Without a trash the uncommitted changes would be lost: refused.
    const again = finishedRepo();
    writeFileSync(join(again, 'docs/specs/auth/notes.md'), 'draft');
    const none = new Hub(again, { tmpBase: temp('empty'), notify: false, trash: null });
    await assert.rejects(none.removeQueue('auth', { unfinished: true }), /no system trash/);
    assert.ok(existsSync(join(again, 'docs/specs/auth/notes.md')));
    none.stop();
  });

  test('a tracked queue goes in one commit of its directory alone, and comes back from that commit', async () => {
    const root = finishedRepo();
    writeFileSync(join(root, 'other.txt'), 'someone else\n');
    git(root, 'add', 'other.txt');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, trash: null });
    const removed = await hub.removeQueue('auth');
    assert.ok(removed.commit);
    assert.equal(existsSync(join(root, 'docs/specs/auth')), false);
    assert.match(git(root, 'log', '-1', '--format=%s'), /^docs\(auth\): remove the finished queue auth \(its task done, gates green at [0-9a-f]+\)$/);
    assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['docs/specs/auth/01-login.md', 'docs/specs/auth/state.yaml']);
    assert.equal(git(root, 'diff', '--cached', '--name-only'), 'other.txt', 'a change someone staged stays staged');
    assert.equal(hub.snapshot.queues.length, 0);
    git(root, 'checkout', `${removed.commit}^`, '--', 'docs/specs/auth');
    assert.ok(existsSync(join(root, 'docs/specs/auth/state.yaml')), 'restored from history');
    hub.stop();
  });

  test('a queue outside git goes to the trash; an unfinished one is refused without the explicit flag', async () => {
    const root = finishedRepo(false);
    git(root, 'rm', '-r', '-q', '--cached', 'docs/specs');
    writeFileSync(join(root, '.gitignore'), 'docs/specs/\n');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-qam', 'local queues');
    const trash = temp('trash');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, trash });
    assert.equal(hub.snapshot.queues[0]?.removable.how, 'trash');
    const removed = await hub.removeQueue('auth');
    assert.equal(removed.commit, null);
    assert.equal(existsSync(join(root, 'docs/specs/auth')), false);
    assert.match(readdirSync(trash).join(), /^auth /);
    hub.stop();
    const busy = new Hub(makeRepo(), { tmpBase: temp('empty'), notify: false, trash, opencode: null });
    await assert.rejects(busy.removeQueue('auth'), /auth is not finished \(3 of 3 tasks are not done\)/);
    busy.stop();
  });

  test('the remove action needs the session token and a localhost origin, and is off in read-only mode', async () => {
    const root = finishedRepo();
    for (const readOnly of [false, true]) {
      const app = createApp({ repos: [root], configFile: null, tmpBase: temp('empty'), notify: false, trash: null, readOnly });
      await app.ready;
      const server = createServer((req, res) => app.handle(req, res));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const session = (await (await fetch(`${base}/api/session`)).json()) as { token: string | null; writable: boolean };
      assert.equal(session.writable, !readOnly);
      const post = (headers: Record<string, string>) => fetch(`${base}/api/p/${idOf(root)}/queues/auth/remove`, { method: 'POST', headers });
      assert.equal((await post({ origin: base })).status, 403, 'no token');
      assert.equal((await post({ origin: 'https://evil.example', 'x-vk-token': session.token ?? '' })).status, 403, 'foreign origin');
      if (readOnly) assert.equal((await post({ origin: base, 'x-vk-token': 'x' })).status, 403);
      else {
        const ok = await post({ origin: base, 'x-vk-token': session.token! });
        assert.equal(ok.status, 200, await ok.clone().text());
        assert.equal(existsSync(join(root, 'docs/specs/auth')), false);
      }
      app.close();
      server.close();
    }
    // An unfinished queue: refused without {"unfinished": true} in the body, removed with it.
    const open = makeRepo();
    git(open, 'config', 'user.name', 't');
    git(open, 'config', 'user.email', 't@t');
    const app = createApp({ repos: [open], configFile: null, tmpBase: temp('empty'), notify: false, trash: null, opencode: null });
    await app.ready;
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { token } = (await (await fetch(`${base}/api/session`)).json()) as { token: string };
    const post = (body: string) => fetch(`${base}/api/p/${idOf(open)}/queues/auth/remove`, { method: 'POST', headers: { origin: base, 'x-vk-token': token, 'content-type': 'application/json' }, body });
    const refused = await post('{}');
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /not finished/);
    assert.equal((await post('not json')).status, 400);
    assert.equal((await post('{"unfinished": true}')).status, 200);
    assert.equal(existsSync(join(open, 'docs/specs/auth')), false);
    app.close();
    server.close();
  });
});

describe('opencode sessions', () => {
  test('tool calls read like Claude Code ones', () => {
    assert.equal(describeOpencodeTool('read', { path: '/r/src/a.ts' }, '/r'), 'Read src/a.ts');
    assert.equal(describeOpencodeTool('shell', { command: 'pnpm test', description: 'tests' }, '/r'), '$ pnpm test  # tests');
    assert.equal(describeOpencodeTool('subagent', { agent: 'general', description: 'spec-run T01-02 auth', prompt: 'x' }, '/r'), 'Agent: spec-run T01-02 auth');
    assert.equal(describeOpencodeTool('skill', { id: 'spec-run' }, '/r'), 'Skill spec-run');
    const error = parseMessage('assistant', JSON.stringify({ content: [{ type: 'tool', name: 'grep', state: { status: 'error', input: { pattern: 'x', path: 'lib' }, error: { message: 'Search path does not exist: lib' } } }] }), 't', '/r');
    assert.deepEqual(error.events.map((e) => e.text), ['Grep x in lib', 'tool error: Search path does not exist: lib']);
  });

  test('a spec-batch session and its spec-run subagent: task, activity, log and timing', () => {
    const root = makeRepo();
    const db = opencodeFixture(root);
    const t0 = Date.now() - 60_000;
    addSession(db, { id: 'ses_main', parent: null, directory: root, busy: t0, prompt: '/spec-batch auth', updated: t0 });
    addSession(db, { id: 'ses_sub', parent: 'ses_main', title: 'spec-run T01-01 auth', directory: root, busy: t0 + 1000, prompt: 'You are a subagent.\n- Do one run for the queue `docs/specs/auth`, task `T01-01`.' });
    addSession(db, { id: 'ses_other', parent: null, directory: '/somewhere/else', busy: t0, prompt: 'Do one run for the queue `docs/specs/auth`, task `T01-02`.' });
    addMessage(db, 'ses_sub', 10, 'assistant', { content: [{ type: 'reasoning', text: 'hm' }, { type: 'tool', name: 'edit', state: { status: 'completed', input: { path: join(root, 'src/login.tsx') } } }] });
    addMessage(db, 'ses_sub', 11, 'assistant', { content: [{ type: 'tool', name: 'shell', state: { status: 'running', input: { command: 'git status --short' } } }] });

    const watcher = new OpencodeWatcher(db.path, root);
    watcher.queues = ['auth'];
    const events = watcher.poll();
    // The newest message of a busy session is held back until it is followed (its tool may still fail).
    assert.deepEqual(events.filter((e) => e.task === 'T01-01').map((e) => e.text), ['prompt: You are a subagent. - Do one run for the queue `docs/specs/auth`, task `T01-01`.', 'Edit src/login.tsx']);
    assert.ok(events.some((e) => e.text === 'command: /spec-batch auth'));
    const sub = watcher.sessions().find((s) => s.id === 'ses_sub');
    assert.deepEqual([sub?.agent, sub?.role, sub?.parent, sub?.queue, sub?.task, sub?.active, sub?.lastAction], ['opencode', 'subagent', 'ses_main', 'auth', 'T01-01', true, '$ git status --short']);
    const main = watcher.sessions().find((s) => s.id === 'ses_main');
    assert.equal(main?.active, true, 'spec-batch is active while its subagent works, though its own row is older');
    assert.equal(watcher.sessions().some((s) => s.id === 'ses_other'), false, 'another directory is another repo');

    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, opencode: db.path });
    const task = hub.snapshot.queues[0]?.tasks.find((t) => t.id === 'T01-01');
    assert.equal(task?.state, 'running');
    assert.equal(task?.timing?.runs.length, 1);
    assert.ok(task?.timing?.runningSince);
    hub.stop();

    // The run ends: the held message is logged, nothing is active, the run has its end.
    addMessage(db, 'ses_sub', 12, 'assistant', { content: [{ type: 'text', text: 'Status: T01-01 done' }] });
    db.run("update session_v2 set time_idle = ?, time_updated = ? where id in ('ses_sub', 'ses_main')", t0 + 50_000, t0 + 50_000);
    assert.deepEqual(watcher.poll().map((e) => e.text), ['$ git status --short', '» Status: T01-01 done']);
    assert.equal(watcher.sessions().some((s) => s.active), false);
    const run = watcher.runs().find((r) => r.task === 'T01-01');
    assert.deepEqual(run && { ...run, start: Date.parse(run.start), end: Date.parse(run.end) }, { queue: 'auth', task: 'T01-01', start: t0 + 1000, end: t0 + 50_000, active: false });
    watcher.close();
    db.close();
  });

  test('a busy session that stopped changing long ago is not active (a crashed agent)', () => {
    const root = makeRepo();
    const db = opencodeFixture(root);
    const old = Date.now() - OPENCODE_STALE_MS - 60_000;
    addSession(db, { id: 'ses_dead', parent: null, directory: root, busy: old, updated: old, prompt: 'Do one run for the queue `docs/specs/auth`, task `T01-01`.' });
    const watcher = new OpencodeWatcher(db.path, root);
    watcher.queues = ['auth'];
    watcher.poll();
    assert.equal(watcher.sessions()[0]?.active, false);
    watcher.close();
    db.close();
  });

  test('no database, or another schema: no sessions, no error', () => {
    const missing = new OpencodeWatcher(join(temp('none'), 'opencode.db'), '/r');
    assert.deepEqual(missing.poll(), []);
    assert.deepEqual(missing.runs(), []);
    const dir = temp('oc-old');
    const old = new DatabaseSync(join(dir, 'opencode.db'));
    old.exec('create table session (id text)');
    old.close();
    assert.deepEqual(new OpencodeWatcher(join(dir, 'opencode.db'), '/r').poll(), []);
  });
});

describe('over SSH', () => {
  const ssh = { SSH_CONNECTION: '192.168.1.20 52344 192.168.1.5 22' };
  test('an SSH session is recognized; the hint is the tunnel to this server and port', () => {
    assert.equal(sshSession({}), null);
    assert.deepEqual(sshSession(ssh), { server: '192.168.1.5' });
    assert.deepEqual(sshSession({ SSH_TTY: '/dev/ttys001' }), { server: null });
    assert.equal(tunnelHint(4317, 'me', {}), null, 'no hint on the machine itself: --open opens the browser');
    const hint = tunnelHint(4318, 'me', ssh) ?? '';
    assert.match(hint, /ssh -N -L 4318:127\.0\.0\.1:4318 me@192\.168\.1\.5/);
    assert.match(hint, /open http:\/\/localhost:4318/);
    assert.doesNotMatch(hint, /VS Code/);
    assert.match(tunnelHint(4317, 'me', { ...ssh, TERM_PROGRAM: 'vscode' }) ?? '', /forwarded for you/);
  });

  test('through a tunnel the Host is localhost: the dashboard answers', async () => {
    // ssh -L 4400:127.0.0.1:<port> makes the browser send Host: localhost:4400 - another port, still localhost.
    const app = createApp({ repos: [makeRepo()], configFile: null, tmpBase: temp('empty'), notify: false, opencode: null });
    await app.ready;
    const server = createServer((req, res) => app.handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const status = await new Promise<number>((resolve) => {
      request({ host: '127.0.0.1', port, path: '/api/workspace', headers: { host: 'localhost:4400' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).end();
    });
    assert.equal(status, 200);
    app.close();
    server.close();
  });
});

describe('run logs', () => {
  test('lists the loop and gate directories of this repo only, and reads files only inside them', () => {
    const base = temp('tmp');
    mkdirSync(join(base, 'spec-run-auth.AbC123'));
    writeFileSync(join(base, 'spec-run-auth.AbC123', '20261128-T01-01.log'), 'hello');
    mkdirSync(join(base, 'spec-run-other.AbC123'));
    mkdirSync(join(base, 'volante-kit-gates-myrepo-20261128-101010-XyZ789'));
    mkdirSync(join(base, 'volante-kit-gates-another-20261128-101010-XyZ789'));
    const dirs = runDirs('myrepo', ['auth'], base);
    assert.deepEqual(dirs.map((d) => `${d.kind}:${d.name}`).sort(), ['gates:20261128-101010', 'loop:auth']);
    const loop = dirs.find((d) => d.kind === 'loop')!;
    assert.equal(readRunFile(dirs, loop.path, '20261128-T01-01.log')?.text, 'hello');
    assert.equal(readRunFile(dirs, loop.path, '../../etc/passwd'), null);
    assert.equal(readRunFile(dirs, '/etc', 'passwd'), null);
  });

  test('a directory that names its repo (.repo) is matched by the repo, not by a name another repo shares', () => {
    const base = temp('tmp-repo');
    const mine = '/w/shop/app';
    const other = '/w/blog/app';
    const dir = (name: string, repo: string | null) => {
      mkdirSync(join(base, name));
      writeFileSync(join(base, name, 'run.log'), 'x');
      if (repo) writeFileSync(join(base, name, '.repo'), `${repo}\n`);
    };
    dir('spec-run-auth.Mine01', mine);
    dir('spec-run-auth.Other1', other);
    dir('spec-run-gone.Mine02', mine); // a queue removed since: still this repo's logs
    dir('spec-run-auth.Old001', null); // an older kit: matched by the queue name, as before
    dir('volante-kit-gates-app-20261201-101010-Mine03', mine);
    dir('volante-kit-gates-app-20261201-101010-Other2', other);
    const found = runDirs('app', ['auth'], base, mine).map((d) => d.path.slice(base.length + 1)).sort();
    assert.deepEqual(found, ['spec-run-auth.Mine01', 'spec-run-auth.Old001', 'spec-run-gone.Mine02', 'volante-kit-gates-app-20261201-101010-Mine03']);
    const files = runDirs('app', ['auth'], base, mine).flatMap((d) => d.files.map((f) => f.name));
    assert.ok(!files.includes('.repo'), 'the .repo file is not a log');
  });

  test('a symbolic link with a run directory name is never listed, nor a link to a file inside one', () => {
    const base = temp('tmp-links');
    const secret = temp('secret');
    writeFileSync(join(secret, 'id_rsa'), 'private');
    // Planted by someone else in a shared /tmp: a link named like a loop or gate directory.
    symlinkSync(secret, join(base, 'spec-run-auth.EvIl12'));
    symlinkSync(secret, join(base, 'volante-kit-gates-myrepo-20261128-101010-EvIl12'));
    mkdirSync(join(base, 'spec-run-auth.AbC123'));
    symlinkSync(join(secret, 'id_rsa'), join(base, 'spec-run-auth.AbC123', 'run.log'));
    const dirs = runDirs('myrepo', ['auth'], base);
    assert.deepEqual(dirs.map((d) => d.path), [join(base, 'spec-run-auth.AbC123')]);
    assert.deepEqual(dirs[0]?.files, [], 'a link inside is not a log file');
    const forged = [{ kind: 'loop' as const, name: 'auth', path: join(base, 'spec-run-auth.EvIl12'), updated: '', files: [{ name: 'id_rsa', size: 7, updated: '' }] }];
    assert.equal(readRunFile(forged, forged[0]!.path, 'id_rsa'), null, 'a linked directory is not read, even when listed');
  });
});

describe('http', () => {
  const root = makeRepo();
  const staticDir = temp('static');
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html>');
  const app = createApp({ repos: [root], configFile: null, tmpBase: temp('empty'), notify: false, staticDir });
  let server: Server;
  let port = 0;
  const ready = new Promise<void>((resolve) => {
    server = createServer((req, res) => app.handle(req, res)).listen(0, '127.0.0.1', () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  after(() => {
    app.close();
    server.close();
  });
  const id = idOf(root);
  const get = async (path: string, init: RequestInit = {}) => {
    await ready;
    await app.ready;
    return fetch(`http://127.0.0.1:${port}${path}`, init);
  };

  test('serves the snapshot and specs, only by file name', async () => {
    const snap = (await (await get(`/api/p/${id}/snapshot`)).json()) as Snapshot;
    assert.equal(snap.queues[0]?.name, 'auth');
    assert.equal((await get(`/api/p/${id}/spec?queue=auth&file=01-login.md`)).status, 200);
    assert.equal((await get(`/api/p/${id}/spec?queue=auth&file=../../.volante-kit/config.json`)).status, 404);
    assert.equal((await get(`/api/p/${id}/spec?queue=..&file=state.yaml`)).status, 404);
    assert.equal((await get(`/api/p/${id}/commit?hash=HEAD`)).status, 404);
    assert.equal((await get('/api/p/nope/snapshot')).status, 404);
    assert.equal((await get('/api/p/..%2F..%2Fetc/snapshot')).status, 404);
  });

  test('answers only requests addressed to localhost (no DNS rebinding)', async () => {
    await ready;
    const status = (host: string) =>
      new Promise<number>((resolve, reject) => {
        request({ host: '127.0.0.1', port, path: '/api/workspace', headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on('error', reject)
          .end();
      });
    assert.equal(await status(`localhost:${port}`), 200);
    assert.equal(await status(`evil.example:${port}`), 403);
  });

  test('--allow-host: a trusted name (tailscale serve) is answered too, its Origin may write', async () => {
    const app = createApp({ repos: [root], configFile: null, tmpBase: temp('empty'), notify: false, opencode: null, allowHosts: ['Box.tail0.ts.net'] });
    const srv = createServer((req, res) => app.handle(req, res));
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const p = (srv.address() as AddressInfo).port;
    const call = (method: string, path: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        request({ host: '127.0.0.1', port: p, method, path, headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on('error', reject)
          // A body only with the POST: a GET body without a length would be read as the next request.
          .end(method === 'POST' ? '{}' : undefined);
      });
    try {
      await app.ready;
      assert.equal(await call('GET', '/api/workspace', { host: 'box.tail0.ts.net:4317' }), 200);
      assert.equal(await call('GET', '/api/workspace', { host: 'evil.example:4317' }), 403);
      const remove = `/api/p/${id}/queues/auth/remove`;
      // The right token: an unknown Origin is refused, the allowed one gets past the check (409: the queue is unfinished).
      assert.equal(await call('POST', remove, { host: 'box.tail0.ts.net', origin: 'https://evil.example', 'x-vk-token': app.token }), 403);
      assert.notEqual(await call('POST', remove, { host: 'box.tail0.ts.net', origin: 'https://box.tail0.ts.net:4317', 'x-vk-token': app.token }), 403);
    } finally {
      app.close();
      srv.close();
    }
  });

  test('a malformed URL does not take the server down', async () => {
    assert.equal((await get('/%E0%A4%A')).status, 404);
    assert.equal((await get('/queue/x')).status, 200);
    assert.equal((await get('/api/workspace')).status, 200);
  });

  test('is read-only', async () => {
    assert.equal((await get('/api/workspace', { method: 'POST' })).status, 405);
    assert.equal((await get(`/api/p/${id}/snapshot`, { method: 'POST' })).status, 405);
    assert.equal((await get('/api/projects', { method: 'POST', body: '{"root": "/"}' })).status, 403, 'adding a project needs the token');
  });
});

describe('closing a user task', () => {
  const CHECK = STATE.replace('tasks:\n', 'tasks:\n  - id: T01-04\n    kind: check\n    title: Login on a phone\n    status: waiting\n    done_when:\n      - the form fits the screen\n');
  function repo(): string {
    const root = makeRepo();
    writeFileSync(join(root, 'docs/specs/auth/state.yaml'), CHECK);
    git(root, 'config', 'user.name', 't');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'commit', '-qam', 'a check');
    return root;
  }

  test('a check goes done in a commit of state.yaml alone; the note stays without an outcome', async () => {
    const root = repo();
    writeFileSync(join(root, 'other.txt'), 'x');
    git(root, 'add', 'other.txt');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, opencode: null });
    const closed = await hub.closeTask('auth', 'T01-04');
    assert.ok(closed.commit);
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'docs(auth): T01-04 done (check, closed in the dashboard)');
    assert.equal(git(root, 'show', '--name-only', '--format=', 'HEAD'), 'docs/specs/auth/state.yaml');
    assert.equal(git(root, 'diff', '--cached', '--name-only'), 'other.txt', 'a change someone staged stays staged');
    const task = hub.snapshot.queues[0]!.tasks.find((t) => t.id === 'T01-04')!;
    assert.equal(task.status, 'done');
    assert.match(task.date ?? '', /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(hub.snapshot.queues[0]!.lint.errors.length, 0);
    await assert.rejects(hub.closeTask('auth', 'T01-04'), /already done/);
    hub.stop();
  });

  test('a decision needs an answer, which replaces the note; agent tasks are refused', async () => {
    const root = repo();
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, opencode: null });
    await assert.rejects(hub.closeTask('auth', 'T01-03'), /write the answer/);
    await assert.rejects(hub.closeTask('auth', 'T01-01'), /the agent closes it/);
    await assert.rejects(hub.closeTask('auth', 'T09-01'), /no task T09-01/);
    await hub.closeTask('auth', 'T01-03', { outcome: '30 days' });
    const task = hub.snapshot.queues[0]!.tasks.find((t) => t.id === 'T01-03')!;
    assert.equal(task.status, 'done');
    assert.equal(task.note, '30 days');
    hub.stop();
  });

  test('state.yaml with uncommitted changes is written, not committed', async () => {
    const root = repo();
    const file = join(root, 'docs/specs/auth/state.yaml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}`.replace('title: Login form', 'title: Login form v2'));
    const head = git(root, 'rev-parse', 'HEAD');
    const hub = new Hub(root, { tmpBase: temp('empty'), notify: false, opencode: null });
    const closed = await hub.closeTask('auth', 'T01-04');
    assert.equal(closed.commit, null);
    assert.match(closed.why ?? '', /uncommitted changes/);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /Login form v2/);
    assert.match(text, /id: T01-04\n    title: Login on a phone\n    kind: check\n    status: done/);
    hub.stop();
  });

  test('the done action needs the session token and a localhost origin, and is off in read-only mode', async () => {
    for (const readOnly of [false, true]) {
      const root = repo();
      const app = createApp({ repos: [root], configFile: null, tmpBase: temp('empty'), notify: false, trash: null, readOnly, opencode: null });
      await app.ready;
      const server = createServer((req, res) => app.handle(req, res));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { token } = (await (await fetch(`${base}/api/session`)).json()) as { token: string | null };
      const post = (headers: Record<string, string>, body = '{}') =>
        fetch(`${base}/api/p/${idOf(root)}/queues/auth/tasks/T01-04/done`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
      assert.equal((await post({ origin: base })).status, 403, 'no token');
      assert.equal((await post({ origin: 'https://evil.example', 'x-vk-token': token ?? '' })).status, 403, 'foreign origin');
      if (readOnly) assert.equal((await post({ origin: base, 'x-vk-token': 'x' })).status, 403);
      else {
        assert.equal((await post({ origin: base, 'x-vk-token': token! }, 'nope')).status, 400);
        assert.equal((await post({ origin: base, 'x-vk-token': token! }, '{"outcome": 3}')).status, 400);
        const ok = await post({ origin: base, 'x-vk-token': token! }, '{"outcome": "fits"}');
        assert.equal(ok.status, 200, await ok.clone().text());
        assert.match(readFileSync(join(root, 'docs/specs/auth/state.yaml'), 'utf8'), /title: Login on a phone\n    kind: check\n    status: done\n    date: [\d-]+\n[^]*?note: fits/);
        assert.equal((await post({ origin: base, 'x-vk-token': token! })).status, 409, 'already done');
      }
      app.close();
      server.close();
    }
  });
});
