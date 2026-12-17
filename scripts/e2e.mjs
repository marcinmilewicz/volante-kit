// npm run e2e: the whole kit for real, with the real Claude Code - it costs tokens (about $1-2 with opus) and takes a
// few minutes, so it is never part of `npm test`.
//
// It installs the kit as a user gets it (the working tree packed with `npm pack`, or `--from-npm [version]` from the
// registry) into an empty directory, makes a small Node repo, and goes through the README: init, diff, sync, check;
// `/spec-prep` turns a plan into a queue; the headless loop does every task it can, the gates run once at the end;
// the user closes the decision the plan asks for; `/spec-batch` does the rest. Then it checks what came out: the queue
// is done and green, one commit per task, the repo's tests pass, the code does what the plan says, `check` and
// `lint` are clean and nothing is left uncommitted.
//
// Claude Code reads the permissions of .claude/settings.json only in a directory the user has trusted (the dialog of
// an interactive session). A temporary repo never is, so a `claude` shim first on PATH passes the same rules as
// `--allowedTools`; HOME stays the real one, because claude needs its login.
//
//   node scripts/e2e.mjs [--from-npm [version]] [--model opus|sonnet|haiku|fable] [--keep]
//
// --model sets runner.model (the spec-run subagent) and the model of every `claude -p`. The directory is removed on
// success, unless --keep; on failure it stays, with the logs of every step.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const KIT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const valueOf = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '';
};
const fromNpm = valueOf('--from-npm');
const model = valueOf('--model') || undefined;
const QUEUE = 'textkit';
const CLAUDE_TIMEOUT = 20 * 60_000;

const realClaude = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim();
if (!realClaude) {
  console.error('e2e needs Claude Code: no `claude` on PATH');
  process.exit(2);
}

const TMP = mkdtempSync(join(tmpdir(), 'volante-kit-e2e-'));
const APP = join(TMP, 'app');
const REPO = join(TMP, QUEUE);
const SHIM = join(TMP, 'bin');
const LOGS = join(TMP, 'logs');
for (const dir of [APP, REPO, SHIM, LOGS]) mkdirSync(dir);

const env = { ...process.env, PATH: `${SHIM}:${process.env.PATH}`, TMPDIR: LOGS, E2E_CLAUDE: realClaude, E2E_MODEL: model ?? '' };
const run = (cmd, argv, options = {}) =>
  execFileSync(cmd, argv, { cwd: REPO, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
const git = (...argv) => run('git', argv).trim();
let kitBin;
const kit = (...argv) => run(kitBin, argv);

let step = '';
const started = Date.now();
const costs = [];
const check = (ok, what) => {
  if (!ok) throw new Error(`${step}: ${what}`);
};
const begin = (name) => {
  step = name;
  console.log(`- ${name} (${Math.round((Date.now() - started) / 1000)}s)`);
};

// One `claude -p` the way a user types it, its JSON answer kept in logs/<name>.json.
function claude(name, prompt) {
  const result = spawnSync('claude', ['-p', prompt, '--permission-mode', 'acceptEdits', '--output-format', 'json'], {
    cwd: REPO,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: CLAUDE_TIMEOUT,
  });
  writeFileSync(join(LOGS, `${name}.json`), result.stdout ?? '');
  writeFileSync(join(LOGS, `${name}.stderr`), result.stderr ?? '');
  check(result.status === 0, `claude exited with ${result.status ?? result.signal}: ${result.stderr}`);
  const answer = JSON.parse(result.stdout);
  check(!answer.is_error, `claude answered with an error: ${answer.result}`);
  if (typeof answer.total_cost_usd === 'number') costs.push([name, answer.total_cost_usd]);
  return answer.result ?? '';
}

async function queueNow() {
  const tool = await import(`${pathToFileURL(join(REPO, '.claude/skills/spec-prep/queue.mjs')).href}?t=${Date.now()}`);
  return tool.readQueue(join(REPO, 'docs/specs', QUEUE));
}

const AGENT_KINDS = new Set(['task', 'fix']);
const SETTINGS = {
  permissions: {
    allow: [
      'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git status:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git diff:*)',
      'Bash(git rev-parse:*)', 'Bash(git cat-file:*)', 'Bash(git branch:*)', 'Bash(node:*)', 'Bash(npm test:*)', 'Bash(npm run:*)',
      'Bash(ls:*)', 'Bash(cat:*)', 'Bash(mkdir:*)',
    ],
  },
};
const PLAN = `# textkit plan

A tiny string utility library, \`src/index.js\`, each function with tests in \`test/\`.

1. \`slugify(text)\`: lowercase, strip diacritics (e.g. "Zażółć gęślą jaźń" -> "zazolc-gesla-jazn"), non-alphanumerics to
   single dashes, no leading/trailing dashes.
2. \`truncate(text, max)\`: at most \`max\` characters including a trailing "…" when cut; never cuts in the middle of a
   word if a space exists within the limit, and leaves no space before the "…".
3. \`wordCount(text)\`: number of words separated by whitespace; empty or whitespace-only text is 0.

Before \`truncate\` is written, the maintainer has to decide whether "…" counts as one character or three (a decision).
`;
// What the plan promises, checked on the code the agents wrote - not on their own tests.
const BEHAVIOUR = `
import { slugify, truncate, wordCount } from './src/index.js';
const fails = [];
const eq = (got, want, what) => { if (got !== want) fails.push(what + ': ' + JSON.stringify(got) + ' !== ' + JSON.stringify(want)); };
eq(slugify('Zażółć gęślą jaźń'), 'zazolc-gesla-jazn', 'slugify diacritics');
eq(slugify('  Hello, World!  '), 'hello-world', 'slugify punctuation');
eq(wordCount(''), 0, 'wordCount empty');
eq(wordCount('  \\n\\t '), 0, 'wordCount whitespace');
eq(wordCount(' one  two\\tthree\\n'), 3, 'wordCount words');
eq(truncate('short', 20), 'short', 'truncate short text');
const cut = truncate('the quick brown fox jumps', 12);
if (cut.length > 12 || !cut.endsWith('…')) fails.push('truncate cut: ' + JSON.stringify(cut));
if (!/^(the|the quick)…$/.test(cut)) fails.push('truncate split a word: ' + JSON.stringify(cut));
if (fails.length) { console.log(fails.join('\\n')); process.exit(1); }
`;

try {
  begin(fromNpm === undefined ? 'install the packed working tree' : `install volante-kit@${fromNpm || 'latest'} from npm`);
  writeFileSync(join(APP, 'package.json'), '{"name": "e2e", "private": true}\n');
  const spec = fromNpm === undefined
    ? join(TMP, JSON.parse(run('npm', ['pack', '--json', '--pack-destination', TMP, KIT], { cwd: KIT }))[0].filename)
    : `volante-kit@${fromNpm || 'latest'}`;
  run('npm', ['install', '--no-audit', '--no-fund', spec], { cwd: APP });
  kitBin = join(APP, 'node_modules', '.bin', 'volante-kit');
  const version = kit('--version').trim();
  console.log(`  volante-kit ${version}, ${run('claude', ['--version']).trim()}, node ${process.version}${model ? `, model ${model}` : ''}`);

  begin('a new repo: init, diff, sync, check');
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'e2e@example.com');
  git('config', 'user.name', 'e2e');
  writeFileSync(join(REPO, 'package.json'), '{ "name": "textkit", "version": "0.0.0", "private": true, "type": "module",\n  "scripts": { "test": "node --test" } }\n');
  writeFileSync(join(REPO, 'AGENTS.md'), '# textkit - rules\n- Plain Node ESM, no dependencies. Code in `src/`, tests in `test/*.test.js` (node:test).\n');
  mkdirSync(join(REPO, 'src'));
  writeFileSync(join(REPO, 'src/index.js'), 'export {};\n');
  git('add', '-A');
  git('commit', '-qm', 'chore: start');
  kit('init');
  const configPath = join(REPO, '.volante-kit/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  check(config.verify.gates.some((g) => g.run === 'npm test'), `init detected no npm test gate: ${JSON.stringify(config.verify.gates)}`);
  if (model) writeFileSync(configPath, JSON.stringify({ ...config, runner: { ...config.runner, model } }, null, 2) + '\n');
  check(/new\s+\.claude\/skills\/spec-run\/spec-run-loop\.sh/.test(kit('diff')), 'diff does not list the loop as new');
  check(/wrote \d+ files, removed 0/.test(kit('sync')), 'sync did not write the files');
  check(kit('check').startsWith(`OK volante-kit ${version}`), 'check is not OK after sync');
  writeFileSync(join(REPO, '.claude/settings.json'), JSON.stringify(SETTINGS, null, 2) + '\n');
  mkdirSync(join(REPO, 'docs'));
  writeFileSync(join(REPO, 'docs/plan-textkit.md'), PLAN);
  git('add', '-A');
  git('commit', '-qm', `chore(volante-kit): ${version}`);
  writeFileSync(
    join(SHIM, 'claude'),
    `#!/usr/bin/env node
// The real claude, with the repo's permission rules as a flag: a temporary directory is never trusted.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
const file = '.claude/settings.json';
const allow = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).permissions?.allow ?? [] : [];
const argv = process.argv.slice(2);
const extra = argv.includes('-p') ? [...(process.env.E2E_MODEL ? ['--model', process.env.E2E_MODEL] : []), ...(allow.length ? ['--allowedTools', ...allow] : [])] : [];
const result = spawnSync(process.env.E2E_CLAUDE, [...argv, ...extra], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
  );
  chmodSync(join(SHIM, 'claude'), 0o755);

  begin('/spec-prep: the plan becomes a queue');
  claude('spec-prep', `/spec-prep ${QUEUE} docs/plan-textkit.md`);
  check(/OK\s/.test(kit('lint')) && /0 with errors/.test(kit('lint')), `lint:\n${kit('lint')}`);
  let queue = await queueNow();
  const agentTasks = queue.tasks.filter((t) => AGENT_KINDS.has(t.kind));
  const decisions = queue.tasks.filter((t) => t.kind === 'decision' && t.status === 'waiting');
  check(agentTasks.length >= 3, `${agentTasks.length} agent tasks for three functions`);
  check(decisions.length >= 1, 'no waiting decision for the question the plan leaves open');
  check(git('status', '--porcelain', '--', 'docs/specs') === '', 'the queue is not committed');
  console.log(`  ${queue.tasks.map((t) => `${t.id} ${t.kind} ${t.status}`).join(', ')}`);

  begin('the headless loop: every ready task, then the gates');
  const loop = spawnSync('bash', [`.claude/skills/spec-run/spec-run-loop.sh`, QUEUE, '10'], { cwd: REPO, env, encoding: 'utf8', timeout: 4 * CLAUDE_TIMEOUT });
  writeFileSync(join(LOGS, 'loop.log'), `${loop.stdout}\n${loop.stderr}`);
  check(loop.status === 0, `the loop exited with ${loop.status ?? loop.signal}:\n${loop.stdout}${loop.stderr}`);
  check(/Done: no ready task left/.test(loop.stdout), `the loop did not run out of tasks:\n${loop.stdout}`);
  if (/no stdin data received/.test(loop.stdout)) console.log('  WARN claude waited 3 s for stdin in every loop run (kit 0.6.1 and older)');
  queue = await queueNow();
  const doneByLoop = queue.tasks.filter((t) => AGENT_KINDS.has(t.kind) && t.status === 'done');
  check(doneByLoop.length >= 1, 'the loop finished no task');
  check(queue.doc.verification?.status === 'green', `verification after the loop: ${JSON.stringify(queue.doc.verification)}`);
  console.log(`  done: ${doneByLoop.map((t) => t.id).join(', ')}; gates ${queue.doc.verification.status}`);

  begin('the user closes the decision');
  for (const task of queue.tasks.filter((t) => t.status === 'waiting')) {
    run('node', ['.claude/skills/spec-prep/queue.mjs', 'set', `docs/specs/${QUEUE}`, task.id, 'status=done', 'note=e2e: the ellipsis counts as one character.']);
  }
  git('commit', '-qam', `docs(${QUEUE}): close the decision`);

  begin('/spec-batch: the rest of the queue');
  claude('spec-batch', `/spec-batch ${QUEUE}`);

  begin('the result');
  queue = await queueNow();
  const open = queue.tasks.filter((t) => t.status !== 'done');
  check(open.length === 0, `not done: ${open.map((t) => `${t.id} ${t.status}`).join(', ')}`);
  check(queue.doc.verification?.status === 'green', `verification: ${JSON.stringify(queue.doc.verification)}`);
  for (const task of queue.tasks.filter((t) => AGENT_KINDS.has(t.kind))) {
    check(task.commit, `${task.id} has no commit`);
    check(git('show', '-s', '--format=%s', task.commit).includes(task.id), `the commit of ${task.id} does not name it`);
  }
  run('npm', ['test']);
  const behaviour = spawnSync('node', ['--input-type=module', '-e', BEHAVIOUR], { cwd: REPO, encoding: 'utf8' });
  check(behaviour.status === 0, `the code does not do what the plan says:\n${behaviour.stdout}${behaviour.stderr}`);
  check(kit('check').startsWith('OK'), 'check is not OK at the end');
  check(/0 with errors/.test(kit('lint')), 'lint found errors at the end');
  check(git('status', '--porcelain', '--untracked-files=no') === '', `uncommitted changes:\n${git('status', '--porcelain')}`);

  const cost = costs.reduce((sum, [, usd]) => sum + usd, 0);
  console.log(`e2e OK: volante-kit ${version}, ${queue.tasks.length} tasks, ${git('rev-list', '--count', 'HEAD')} commits, ` +
    `${Math.round((Date.now() - started) / 1000)}s${cost ? `, $${cost.toFixed(2)} in spec-prep and spec-batch (the loop's runs not counted)` : ''}`);
} catch (error) {
  console.error(`e2e FAILED - ${error.message}${error.stderr ? `\n${error.stderr}` : ''}`);
  process.exitCode = 1;
} finally {
  if (keep || process.exitCode) console.log(`  repo, logs and the claude answers in ${TMP}`);
  else if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
}
