import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyDefaults, parseAddendum } from '../lib/config.mjs';
import { generate, writeFiles } from '../lib/generate.mjs';
import { readQueue } from '../core/skills/spec-prep/queue.mjs';

// A stand-in for `claude -p`: does the task named in the prompt the way spec-run would in a loop run (one commit with
// the code and state.yaml; the loop records the hash). T01-02 introduces a bug; its fix task removes it. Every prompt
// is logged.
const STUB = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, fstatSync, writeFileSync } from 'node:fs';
const prompt = process.argv[process.argv.indexOf('-p') + 1];
appendFileSync(process.env.STUB_LOG, prompt + '\\n');
if (process.argv[process.argv.indexOf('--agent') + 1] !== 'spec-run') throw new Error('not the spec-run agent');
if (fstatSync(0).isFIFO()) appendFileSync(process.env.STUB_LOG, 'STDIN IS A PIPE\\n');
if (process.env.STUB_UNTRUSTED) {
  console.log('Ignoring 3 permissions.allow entries from .claude/settings.json: this workspace has not been trusted.');
  console.log('I could not commit: git commit needs an approval.');
  process.exit(0);
}
const id = prompt.match(/task (T[0-9]+-[A-Za-z0-9]+)/)[1];
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const tool = '.claude/skills/spec-prep/queue.mjs';
const file = id === 'T01-02' ? 'src/b.js' : id.endsWith('a') ? 'src/b.js' : \`src/\${id}.js\`;
writeFileSync(file, id === 'T01-02' ? 'bug\\n' : \`ok \${id}\\n\`);
if (process.env.STUB_TWO && id === 'T01-01') writeFileSync('src/a.js', 'ok\\n');
if (process.env.STUB_TWO && id === 'T01-01') git('add', 'src/a.js');
execFileSync('node', [tool, 'set', 'docs/specs/demo', id, 'status=done', 'date=2026-11-28']);
git('add', file);
git('commit', '-q', '-m', \`feat: \${file} (\${id})\`, '--', file, ...(process.env.STUB_TWO && id === 'T01-01' ? ['src/a.js'] : []), 'docs/specs/demo/state.yaml');
console.log('Queue: demo\\nCommit: x\\nStatus: ' + id + ' done\\nDerived: none');
`;

function loopRepo(mode, tasks = [['T01-01', '01-a.md', []], ['T01-02', '01-a.md', []], ['T02-01', '02-b.md', []]], extraEnv = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'vk-loop-'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const config = applyDefaults({
    format: 3,
    queue: { root: 'docs/specs', example: 'demo' },
    commit: { example: 'feat: ... (<id>)' },
    verify: { mode, gates: [{ name: 'test', run: "node -e \"if (require('fs').readFileSync('src/b.js','utf8').includes('bug')) { console.log('FAIL src/b.js src/a.js'); process.exit(1) }\"" }] },
  });
  writeFiles(repo, generate(config, parseAddendum('').sections));
  const dir = join(repo, 'docs/specs/demo');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/b.js'), 'ok\n');
  writeFileSync(join(dir, '01-a.md'), '### T01-01 A\n\n### T01-02 B\n');
  writeFileSync(join(dir, '02-b.md'), '### T02-01 C\n');
  writeFileSync(join(dir, 'state.yaml'), `format: 3\ntasks:\n${tasks.map(([id, spec, deps]) => `  - id: ${id}\n    title: ${id}\n    spec: ${spec}\n    depends_on: [${deps.join(', ')}]\n    status: todo\n`).join('')}`);
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: start');
  const bin = join(repo, '.stub-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), STUB);
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.stub-bin/\nprompts.log\n');
  const run = (...args) =>
    spawnSync('bash', ['.claude/skills/spec-run/spec-run-loop.sh', 'demo', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: join(repo, 'prompts.log'), TMPDIR: mkdtempSync(join(tmpdir(), 'vk-logs-')), ...extraEnv },
    });
  return { repo, git, dir, run };
}

test('headless loop, run mode: tasks defer, one gate run at the end, a red gate is repaired and re-verified', () => {
  const { repo, git, dir, run } = loopRepo('run');
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const queue = readQueue(dir);
  assert.deepEqual(queue.tasks.map((t) => `${t.id} ${t.kind} ${t.status}`), ['T01-01 task done', 'T01-02 task done', 'T01-02a fix done', 'T02-01 task done']);
  assert.equal(queue.doc.verification.status, 'green');
  const log = readFileSync(join(repo, 'prompts.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 4);
  assert.match(log[0], /task T01-01, .*Verification: deferred/);
  assert.doesNotMatch(log[3], /Verification: deferred/, 'the fix task runs its own gates');
  assert.match(log[3], /task T01-02a, /);
  assert.equal((result.stdout.match(/^Gates -> /gm) ?? []).length, 2, 'two gate runs: red, then green after the repair');
  assert.match(result.stdout, /Repair round 1/);
  assert.match(result.stdout, /Done: no ready task left/);
  assert.match(git('log', '-1', '--format=%s'), /gates green/);
  // Every log directory names its repo (.repo): the loop's and the gate runner's.
  const logDirs = [...result.stdout.matchAll(/^Logs: (.+)$/gm)].map((m) => m[1]);
  assert.equal(logDirs.length, 1, 'the loop prints its log directory once');
  assert.equal(readFileSync(join(logDirs[0], '.repo'), 'utf8'), `${realpathSync(repo)}\n`);
  // One commit per task; the loop recorded every hash, and the gate commit carried them.
  assert.match(log[0], /Commit hash: recorded by the orchestrator/);
  assert.doesNotMatch(git('log', '--format=%s'), /commit hash of/);
  for (const t of queue.tasks) assert.match(git('show', '-s', '--format=%s', t.commit), new RegExp(`\\(${t.id}\\)`), t.id);
  assert.equal(git('status', '--porcelain'), '');
});

test('headless loop: of two fix tasks for one cause only the first gets a run, the other is closed as green', () => {
  const { repo, git, dir, run } = loopRepo('run', undefined, { STUB_TWO: '1' });
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const queue = readQueue(dir);
  const fixes = queue.tasks.filter((t) => t.kind === 'fix');
  assert.deepEqual(fixes.map((t) => `${t.id} ${t.status}`), ['T01-01a done', 'T01-02a done']);
  assert.match(result.stdout, /RED T01-01a: nothing changed since the red gate run/, 'the gates were red a moment ago: not run again');
  assert.match(result.stdout, /CLOSED T01-02a: test already green/);
  assert.match(fixes[1].note, /Closed without a run/);
  const prompts = readFileSync(join(repo, 'prompts.log'), 'utf8').trim().split('\n');
  assert.equal(prompts.length, 4, 'three tasks and one fix');
  assert.match(prompts[3], /T01-01a.*checked just now: RED T01-01a/);
  // ui/server/sessions.ts finds the task of a run by this phrase.
  for (const prompt of prompts) assert.match(prompt, /one run for the queue docs\/specs\/demo, task T\d+-/);
  assert.equal(queue.doc.verification.status, 'green');
  assert.equal(git('status', '--porcelain'), '');
});

test('headless loop, spec mode: the gates also run when the next task belongs to another spec', () => {
  const { dir, run } = loopRepo('spec');
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const ids = readQueue(dir).tasks.map((t) => t.id);
  assert.deepEqual(ids, ['T01-01', 'T01-02', 'T01-02a', 'T02-01']);
  assert.ok(result.stdout.indexOf('Repair round 1') < result.stdout.indexOf('Run T02-01'), 'spec 01 is repaired before spec 02 starts');
  assert.equal((result.stdout.match(/^Gates -> /gm) ?? []).length, 3, 'red at the spec boundary, green after the fix, green at the end');
});

test('headless loop, task mode: no gate run and no deferral', () => {
  const { dir, run, git } = loopRepo('task');
  const result = run('2');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Gates ->/);
  assert.match(result.stdout, /limit of 2 task runs reached/);
  assert.equal(readQueue(dir).doc.verification, undefined);
  // No gate run commits the last hash: the loop does, when it ends.
  assert.match(result.stdout, /Committed the recorded commit hashes/);
  assert.equal(git('status', '--porcelain'), '');
  assert.ok(readQueue(dir).tasks.slice(0, 2).every((t) => t.commit), 'both hashes recorded');
});

test('headless loop: after a red gate only fix tasks run, even when a ready task comes first in the order', () => {
  const { dir, run } = loopRepo('spec', [['T02-01', '02-b.md', ['T01-02']], ['T01-01', '01-a.md', []], ['T01-02', '01-a.md', []]]);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.indexOf('Run T01-02a') < result.stdout.indexOf('Run T02-01'), 'the fix runs before the next task');
  assert.equal(readQueue(dir).doc.verification.status, 'green');
  assert.doesNotMatch(result.stdout, /Repair round 2/);
});

test('headless loop: the limit must be a number', () => {
  const { run } = loopRepo('run');
  assert.equal(run('ten').status, 2);
});

test('headless loop: claude gets no stdin to wait for', () => {
  const { repo, run } = loopRepo('task');
  assert.equal(run('1').status, 0);
  assert.doesNotMatch(readFileSync(join(repo, 'prompts.log'), 'utf8'), /STDIN IS A PIPE/);
});

test('headless loop: a run in an untrusted directory stops the loop with what to do', () => {
  const { repo, run, git } = loopRepo('run', undefined, { STUB_UNTRUSTED: '1' });
  const head = git('rev-parse', 'HEAD');
  const result = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /not trusted.*\n.*accept the trust dialog/);
  assert.equal(readFileSync(join(repo, 'prompts.log'), 'utf8').trim().split('\n').length, 1, 'one run, not one per task');
  assert.equal(git('rev-parse', 'HEAD'), head);
});
