import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyDefaults, parseAddendum } from '../lib/config.mjs';
import { generate, writeFiles } from '../lib/generate.mjs';
import { mentionedFiles } from '../core/skills/spec-prep/gates.mjs';
import { lintQueue, nextTask, pendingVerification, readQueue, setFields } from '../core/skills/spec-prep/queue.mjs';

const CHECK = `import { readFileSync } from 'node:fs';
const b = readFileSync('src/b.js', 'utf8');
if (b.includes('bug')) { console.log('FAIL src/b.js > adds numbers: expected 2, got 3'); process.exit(1); }
console.log('2 tests passed');
`;

function factory({ committed = true, gates } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'vk-gates-'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const config = applyDefaults({
    format: 3,
    queue: { root: 'docs/specs', example: 'demo', committed },
    commit: { example: 'feat: ... (<id>)' },
    verify: {
      mode: 'run',
      gates: gates ?? [
        { name: 'typecheck', run: 'node -e "process.exit(0)"' },
        { name: 'test', run: 'node check.mjs', fix: 'node -e 0' },
      ],
    },
  });
  writeFiles(repo, generate(config, parseAddendum('').sections));
  const dir = join(repo, 'docs/specs/demo');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'check.mjs'), CHECK);
  writeFileSync(join(repo, 'src/b.js'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(join(dir, '01-a.md'), '# 01\n\n### T01-01 A\n\n### T01-02 B\n');
  writeFileSync(
    join(dir, 'state.yaml'),
    'format: 3\ntasks:\n  - id: T01-01\n    title: A\n    spec: 01-a.md\n    depends_on: []\n    status: todo\n  - id: T01-02\n    title: B\n    spec: 01-a.md\n    depends_on: [T01-01]\n    status: todo\n  - id: T01-03\n    title: C\n    spec: 01-a.md\n    depends_on: [T01-02]\n    status: todo\n',
  );
  writeFileSync(join(dir, '01-a.md'), '# 01\n\n### T01-01 A\n\n### T01-02 B\n\n### T01-03 C\n');
  if (!committed) writeFileSync(join(repo, '.gitignore'), 'docs/specs/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: kit and queue');
  const start = git('rev-parse', 'HEAD');
  // A task run: code commit, then the hash in state.yaml (its own commit in a committed queue).
  const task = (id, file, content) => {
    writeFileSync(join(repo, file), content);
    git('add', file);
    git('commit', '-q', '-m', `feat: ${file} (${id})`);
    setFields(readQueue(dir), id, ['status=done', 'date=2026-11-28', `commit=${git('rev-parse', '--short=9', 'HEAD')}`]);
    if (committed) git('commit', '-q', '-m', `docs(demo): commit hash of ${id}`, '--', 'docs/specs/demo/state.yaml');
  };
  const gatesRun = (...args) =>
    spawnSync(process.execPath, [join(repo, '.claude/skills/spec-prep/gates.mjs'), 'docs/specs/demo', ...args], { cwd: repo, encoding: 'utf8' });
  return { repo, git, dir, start, task, gatesRun };
}

test('a red gate becomes a fix task right after the task that caused it; the repaired run is green', () => {
  const { git, dir, start, task, gatesRun } = factory();
  task('T01-01', 'src/a.js', 'export const a = 1;\n');
  task('T01-02', 'src/b.js', 'export const add = (a, b) => a + b + 1; // bug\n');
  assert.equal(pendingVerification(readQueue(dir)).pending, true);

  const red = gatesRun('--record', '--base', start);
  assert.equal(red.status, 1, red.stdout + red.stderr);
  assert.match(red.stdout, /PASS typecheck/);
  assert.match(red.stdout, /FAIL test/);
  assert.match(red.stdout, /suspects: demo\/T01-02 \(src\/b\.js\)/, 'the task whose commit changed the named file');
  assert.match(red.stdout, /Fix tasks: demo\/T01-02a/);
  const logDir = red.stdout.match(/Logs: (\S+)/)?.[1];
  assert.equal(readFileSync(join(logDir, '.repo'), 'utf8'), `${git('rev-parse', '--show-toplevel')}\n`, 'the log directory names its repo');

  const queue = readQueue(dir);
  assert.deepEqual(queue.tasks.map((t) => t.id), ['T01-01', 'T01-02', 'T01-02a', 'T01-03'], 'the fix comes before the next task');
  const fix = queue.tasks[2];
  assert.equal(fix.kind, 'fix');
  assert.deepEqual(fix.gates, ['test']);
  assert.deepEqual(fix.read, ['src/b.js']);
  assert.doesNotMatch(fix.scope, /expected 2, got 3/, 'no gate output in the queue');
  assert.doesNotMatch(readFileSync(join(dir, 'state.yaml'), 'utf8'), /expected 2, got 3/);
  assert.match(fix.scope, /`node \.claude\/skills\/spec-prep\/gates\.mjs docs\/specs\/demo --only test`/, 'the task reruns its gate to see the error');
  assert.match(red.stdout, /expected 2, got 3/, 'the terminal shows the end of the output');
  assert.match(red.stdout, /red twice/);
  assert.match(fix.scope, /Start with the autofix `node -e 0`/);
  assert.match(fix.scope, /Do not delete, skip or weaken a test/);
  assert.deepEqual(queue.doc.verification.failed, ['test']);
  assert.deepEqual(lintQueue(dir).errors, []);
  assert.match(git('log', '-1', '--format=%s'), /^docs\(demo\): gates red at [0-9a-f]{9}$/);
  assert.equal(git('status', '--porcelain'), '', 'everything is committed');
  assert.equal(nextTask(readQueue(dir)).id, 'T01-02a', 'the loop takes the fix first');

  const again = gatesRun('--record', '--base', start);
  assert.equal(again.status, 1);
  assert.equal(readQueue(dir).tasks.filter((t) => t.kind === 'fix').length, 1, 'a second red run refreshes the open fix task');

  const only = gatesRun('--only', 'test');
  assert.equal(only.status, 1, 'a fix task checks only its gates');
  assert.doesNotMatch(only.stdout, /typecheck/);
  task('T01-02a', 'src/b.js', 'export const add = (a, b) => a + b;\n');
  assert.equal(gatesRun('--only', 'test').status, 0);

  const green = gatesRun('--record', '--base', start);
  assert.equal(green.status, 0, green.stdout);
  assert.match(green.stdout, /Recorded green/);
  assert.equal(readQueue(dir).doc.verification.status, 'green');
  assert.equal(pendingVerification(readQueue(dir)).pending, false);
  assert.match(git('log', '-1', '--format=%s'), /^docs\(demo\): gates green at/);
});

test('a gate already red before the work gets no fix task; --record needs the full set', () => {
  const { start, gatesRun, dir, repo, git } = factory();
  writeFileSync(join(repo, 'src/b.js'), '// bug from before\n');
  git('commit', '-q', '-am', 'chore: someone else');
  const red = gatesRun('--record', '--base', git('rev-parse', 'HEAD'));
  assert.equal(red.status, 1);
  assert.match(red.stdout, /no task of this work is a suspect/);
  assert.equal(readQueue(dir).tasks.some((t) => t.kind === 'fix'), false);
  assert.equal(readQueue(dir).doc.verification.status, 'red');
  assert.equal(gatesRun('--record', '--only', 'test').status, 2);
  void start;
});

test('<base> in a command is the commit where the unverified work starts; a local queue is not committed', () => {
  const { gatesRun, start, git, dir } = factory({ committed: false, gates: [{ name: 'affected', run: 'echo since=<base>' }] });
  const run = gatesRun('--record', '--base', start);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp(`echo since=${start}`));
  assert.equal(readQueue(dir).doc.verification.status, 'green', 'recorded in place');
  assert.equal(git('log', '-1', '--format=%s'), 'chore: kit and queue', 'no commit for a local queue');
});

test('attribution helpers', () => {
  const changed = ['apps/web/src/login.ts', 'src/b.js', 'README.md'];
  const output = '\x1b[31mFAIL\x1b[0m src/login.ts:12:3 - error\n  at /repo/src/b.js:4\nsee index.ts';
  assert.deepEqual(mentionedFiles(output, '/repo', changed), ['apps/web/src/login.ts', 'src/b.js']);
});

test('the base covers all unverified work: an interrupted run and a red run are not skipped by a later run start', () => {
  const { git, dir, start, task, gatesRun } = factory({ gates: [{ name: 'affected', run: 'echo since=<base>' }] });
  task('T01-01', 'src/a.js', 'a\n');
  const later = git('rev-parse', 'HEAD');
  // Never verified: the run that did T01-01 was interrupted; a new run starts later.
  const first = gatesRun('--base', later);
  assert.match(first.stdout, new RegExp(`echo since=${start}`), 'from the commit before the oldest unverified task, not from the new run start');

  const { git: git2, task: task2, gatesRun: gatesRun2, dir: dir2 } = factory({ gates: [{ name: 'test', run: 'node check.mjs' }, { name: 'affected', run: 'echo since=<base>' }] });
  const runStart = git2('rev-parse', 'HEAD');
  task2('T01-01', 'src/b.js', 'bug\n');
  assert.equal(gatesRun2('--record', '--base', runStart).status, 1);
  assert.equal(readQueue(dir2).doc.verification.since, runStart.slice(0, 9), 'a red run remembers where its work starts');
  task2('T01-01a', 'src/b.js', 'fixed\n');
  const next = gatesRun2('--record', '--base', git2('rev-parse', 'HEAD'));
  assert.equal(next.status, 0, next.stdout);
  assert.match(next.stdout, new RegExp(`echo since=${runStart}`), 'the next run starts where the red one did');
  assert.equal(readQueue(dir2).doc.verification.since, undefined, 'green drops it');
  void dir;
});

test('attribution goes by the recorded commit, so equal ids in two queues are told apart; a dirty tree is reported', () => {
  const { repo, git, start, task, dir } = factory();
  task('T01-01', 'src/a.js', 'a\n');
  // A second queue with the same ids; its T01-01 breaks the test.
  const other = join(repo, 'docs/specs/other');
  mkdirSync(other);
  writeFileSync(join(other, '01-x.md'), '### T01-01 X\n');
  writeFileSync(join(other, 'state.yaml'), 'format: 3\ntasks:\n  - id: T01-01\n    title: X\n    spec: 01-x.md\n    status: todo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'docs: other queue');
  writeFileSync(join(repo, 'src/b.js'), 'bug\n');
  git('commit', '-q', '-am', 'feat: b (T01-01)');
  setFields(readQueue(other), 'T01-01', ['status=done', `commit=${git('rev-parse', '--short=9', 'HEAD')}`]);
  git('commit', '-q', '-m', 'docs(other): hash', '--', 'docs/specs/other/state.yaml');
  writeFileSync(join(repo, 'check.mjs'), `${readFileSync(join(repo, 'check.mjs'), 'utf8')}\n`);
  const run = spawnSync(process.execPath, [join(repo, '.claude/skills/spec-prep/gates.mjs'), 'docs/specs/demo', 'docs/specs/other', '--base', start], { cwd: repo, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /suspects: other\/T01-01 \(src\/b\.js\)/);
  assert.match(run.stdout, /WARN 1 tracked files have uncommitted changes.*check\.mjs/);
  void dir;
});


test('a gate red once and green on the retry is flaky: a warning, no fix task', () => {
  const flaky = "node -e \"const fs=require('fs'); if (!fs.existsSync('.flaky')) { fs.writeFileSync('.flaky', ''); process.exit(1) }\"";
  const { dir, start, task, gatesRun } = factory({ gates: [{ name: 'test', run: flaky }] });
  task('T01-01', 'src/a.js', 'a\n');
  const run = gatesRun('--record', '--base', start);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /WARN test is flaky: red, then green on the retry/);
  assert.equal(readQueue(dir).tasks.some((t) => t.kind === 'fix'), false);
  assert.equal(readQueue(dir).doc.verification.status, 'green');
});

test('commit hashes recorded by the orchestrator ride along with the gate commit; other uncommitted changes stop it', () => {
  const { git, dir, start, gatesRun, repo } = factory();
  // A run from spec-batch: one commit with the code and state.yaml, then the orchestrator records the hash in place.
  writeFileSync(join(repo, 'src/a.js'), 'ok\n');
  setFields(readQueue(dir), 'T01-01', ['status=done', 'date=2026-11-28']);
  git('add', 'src/a.js');
  git('commit', '-q', '-m', 'feat: src/a.js (T01-01)', '--', 'src/a.js', 'docs/specs/demo/state.yaml');
  const hash = git('rev-parse', '--short=9', 'HEAD');
  setFields(readQueue(dir), 'T01-01', [`commit=${hash}`]);
  const green = gatesRun('--record', '--base', start);
  assert.equal(green.status, 0, green.stdout + green.stderr);
  assert.equal(git('status', '--porcelain'), '', 'the hash went into the gate commit');
  // A hash like 79e919645 reads as a YAML number, so the writer quotes it.
  assert.match(git('show', 'HEAD:docs/specs/demo/state.yaml'), new RegExp(`^    commit: "?${hash}"?$`, 'm'));
  setFields(readQueue(dir), 'T01-02', ['note=someone else']);
  const refused = gatesRun('--record', '--base', start);
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /has uncommitted changes/);
});

test('--fix: red is dispatched, a fix task whose gates are green meanwhile is closed and committed', () => {
  const { repo, git, dir, start, task, gatesRun } = factory();
  task('T01-01', 'src/b.js', 'bug\n');
  assert.equal(gatesRun('--record', '--base', start).status, 1);

  const same = gatesRun('--fix', 'T01-01a');
  assert.equal(same.status, 1);
  assert.match(same.stdout, /^RED T01-01a: nothing changed since the red gate run/);

  writeFileSync(join(repo, 'src/other.js'), 'x\n');
  git('add', 'src/other.js');
  git('commit', '-q', '-m', 'something else');
  const red = gatesRun('--fix', 'T01-01a');
  assert.equal(red.status, 1);
  const log = red.stdout.match(/^RED T01-01a: test \(output: (.+)\) - dispatch it/)[1];
  assert.match(readFileSync(log, 'utf8'), /expected 2, got 3/, 'the run reads the error there');
  assert.equal(readQueue(dir).tasks.find((t) => t.id === 'T01-01a').status, 'todo');

  writeFileSync(join(repo, 'src/b.js'), 'ok\n');
  git('commit', '-q', '-am', 'the user fixed it');
  setFields(readQueue(dir), 'T01-01', ['note=someone else']);
  const refused = gatesRun('--fix', 'T01-01a');
  assert.equal(refused.status, 3, 'another change of state.yaml is not committed along');
  git('checkout', '-q', '--', 'docs/specs/demo/state.yaml');

  const closed = gatesRun('--fix', 'T01-01a');
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const fix = readQueue(dir).tasks.find((t) => t.id === 'T01-01a');
  assert.equal(fix.status, 'done');
  assert.match(fix.note, /^Closed without a run: test already green on/);
  assert.equal(git('status', '--porcelain'), '');
  assert.match(git('log', '-1', '--format=%s'), /T01-01a closed, its gates are green/);
  assert.equal(pendingVerification(readQueue(dir)).pending, true, 'the full gate run still has to confirm it');
  assert.equal(lintQueue(dir).errors.length, 0);

  assert.equal(gatesRun('--fix', 'T01-01a').status, 2, 'only an open fix task');
  assert.equal(gatesRun('--fix', 'T01-01').status, 2);
  assert.equal(gatesRun('--fix').status, 2);
});
