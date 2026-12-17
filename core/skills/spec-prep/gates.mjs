#!/usr/bin/env node
// volante-kit: the gate runner (docs/FORMAT.md, "Verification"). Copied 1:1 into the repo, no dependencies.
//
//   node gates.mjs <queue dir> [...] [--record] [--final] [--base <commit>] [--only <gate>,<gate>]
//   node gates.mjs <queue dir> --fix <id>
//
// Runs the project's gates (gates.json next to this file, generated from verify.* in .volante-kit/config.json)
// once, on the working tree, from the repo root, and prints one line per gate. For a red gate it names the
// suspects: the tasks whose commits since the base changed a file the output mentions (failure-informed culprit
// finding, as a merge queue does after a red batch; without a match, the last task of the range).
//
//   --record  write the result into the `verification` block of every given state.yaml, add one `fix` task per
//             suspect task (right after it, so the loop takes it first) and, in a committed queue, commit the
//             state.yaml files. Only with the full gate set (not with --only).
//   --final   after green gates, also run the final gates (verify.final).
//   --base    the run start, used for a queue with no gate run and no task commit yet; a gate command may contain
//             <base> (e.g. `nx affected -t test --base=<base>`), replaced with the commit the unverified work
//             starts at (see resolveBase).
//   --only    run only the named gates (a fix task checking its own gates).
//   --fix     before a fix task is dispatched: run its gates, and when they are already green (an earlier fix or the
//             user repaired the cause) close the task in state.yaml, so no agent is started to find nothing to do.
//             When nothing changed since the red gate run, they are red without running them again.
//
// Exit code: 0 = every gate green (--fix: the task is closed), 1 = a gate red (--fix: dispatch the task), 2 = bad invocation or configuration, 3 = not recorded.
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGENT_KINDS, derivedId, readQueue, setFields, uncommittedChange, writeQueue } from './queue.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const EXCERPT_LINES = 15;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;
export class GateError extends Error {}

export function loadGates(file = join(HERE, 'gates.json')) {
  if (!existsSync(file)) throw new GateError(`${file} is missing - run volante-kit sync`);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  for (const gate of [...config.gates, ...config.final]) {
    if (!gate.name || !gate.run) throw new GateError(`${file}: every gate has a name and a run command`);
  }
  return config;
}

function git(root, args, { quiet = true } = {}) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'] }).trim();
}

function tryGit(root, args) {
  try {
    return git(root, args);
  } catch {
    return null;
  }
}

/** A commit that exists and is HEAD or an ancestor of it, as a full hash; null otherwise. */
function inHistory(root, ref) {
  const full = tryGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return full && tryGit(root, ['merge-base', '--is-ancestor', full, 'HEAD']) !== null ? full : null;
}

/** The parent of the oldest commit of a done agent task that is in HEAD's history (one `git rev-list`). */
function beforeOldestTask(root, queue) {
  const commits = queue.tasks.filter((t) => AGENT_KINDS.includes(t.kind) && t.status === 'done' && t.commit).map((t) => t.commit);
  if (!commits.length) return null;
  const byPrefix = new Map(commits.map((c) => [c.slice(0, 7), c]));
  const history = (tryGit(root, ['rev-list', 'HEAD']) ?? '').split('\n').filter(Boolean);
  const oldest = history.findLast((hash) => hash.startsWith(byPrefix.get(hash.slice(0, 7)) ?? '-'));
  return oldest ? inHistory(root, `${oldest}^`) : null;
}

/**
 * Where the unverified work starts, so that <base> in a gate command covers all of it and nothing is recorded
 * green that no gate saw: per queue, the last green run (verification.commit), or after a red run the base that
 * run used (verification.since), or for a never verified queue the commit before its oldest task commit, or
 * --base. The oldest of these over the queues (their merge base); without any, the merge base with the base branch.
 */
export function resolveBase(root, queues, { base, fallbackRef }) {
  if (base && !inHistory(root, base)) throw new GateError(`--base ${base} is not a commit in this history`);
  const points = queues.map((queue) => {
    const v = queue.doc?.verification;
    const recorded = v?.status === 'green' ? v.commit : v?.status === 'red' ? v.since : null;
    // A recorded commit that is not in this history (rebase, amend) proves nothing: treat the queue as never verified.
    return (recorded ? inHistory(root, recorded) : null) ?? beforeOldestTask(root, queue) ?? (base ? inHistory(root, base) : null);
  });
  const known = [...new Set(points.filter(Boolean))];
  if (known.length === 1) return known[0];
  if (known.length > 1) return tryGit(root, ['merge-base', '--octopus', ...known]);
  return fallbackRef ? tryGit(root, ['merge-base', 'HEAD', fallbackRef]) : null;
}

function runGate(gate, { root, base, logDir }, attempt = '') {
  const command = gate.run.replaceAll('<base>', base ?? '');
  const log = join(logDir, `${gate.name}${attempt}.log`);
  return new Promise((done) => {
    const started = Date.now();
    const file = createWriteStream(log, { flags: 'wx', mode: 0o600 });
    let output = '';
    const take = (chunk) => {
      file.write(chunk);
      output += chunk.toString();
      if (output.length > OUTPUT_LIMIT) output = output.slice(-OUTPUT_LIMIT);
    };
    const child = spawn(command, { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (error) => take(`\n${error.message}\n`));
    child.on('close', (code, signal) => {
      file.end();
      done({ gate, command, ok: code === 0, code: code ?? signal, seconds: (Date.now() - started) / 1000, log, output });
    });
  });
}

/**
 * Runs a gate, and a red one once more when `retry` is on: a gate that is green the second time is flaky, not red -
 * a merge queue does the same before it blames a change, so a flaky test does not become a fix task.
 */
async function runChecked(gate, options) {
  const first = await runGate(gate, options);
  if (first.ok || !options.retry) return first;
  const second = await runGate(gate, options, '.retry');
  return { ...second, flaky: second.ok, seconds: first.seconds + second.seconds };
}

async function runAll(gates, options, parallel) {
  if (parallel) return Promise.all(gates.map((gate) => runChecked(gate, options)));
  const results = [];
  for (const gate of gates) results.push(await runChecked(gate, options));
  return results;
}

/** Repo files a gate output mentions, limited to the files changed since the base. */
export function mentionedFiles(output, root, changed) {
  const text = output.replace(ANSI, '');
  const tokens = new Set();
  for (const [token] of text.matchAll(/[\w@.+~\-/\\]+\.[A-Za-z0-9]{1,10}/g)) {
    let path = token.replaceAll('\\', '/');
    if (isAbsolute(path)) path = relative(root, path);
    path = path.replace(/^(\.\/)+/, '');
    if (path && !path.startsWith('..')) tokens.add(path);
  }
  const found = new Set();
  for (const file of changed) {
    for (const token of tokens) {
      if (token === file || (token.includes('/') && file.endsWith(`/${token}`))) found.add(file);
    }
  }
  return [...found].sort();
}

/** Finds the task whose recorded commit is a given full hash (ids repeat across queues, hashes do not). */
function taskOwners(queues) {
  const byPrefix = new Map();
  for (const queue of queues) {
    for (const task of queue.tasks) {
      if (!AGENT_KINDS.includes(task.kind) || !task.commit) continue;
      const key = task.commit.slice(0, 7);
      byPrefix.set(key, [...(byPrefix.get(key) ?? []), { queue, task }]);
    }
  }
  return (hash) => (byPrefix.get(hash.slice(0, 7)) ?? []).find(({ task }) => hash.startsWith(task.commit)) ?? null;
}

/**
 * The tasks a red gate points to: [{ queue, id, files, guessed }]. A file the output mentions belongs to the task
 * whose recorded commit is the most recent commit in base..HEAD that changed it. Without such a file, the task of
 * the last task commit of the range (guessed). Empty when the range has no task commit - the gate was red before
 * this work.
 */
export function suspectsOf(output, { root, base, queues }) {
  if (!base) return [];
  const ownerOf = taskOwners(queues);
  const changed = (tryGit(root, ['diff', '--name-only', `${base}..HEAD`]) ?? '').split('\n').filter(Boolean);
  const byTask = new Map();
  const add = ({ queue, task }, file, guessed) => {
    const key = `${queue.name}/${task.id}`;
    if (!byTask.has(key)) byTask.set(key, { queue, id: task.id, files: [], guessed });
    if (file) byTask.get(key).files.push(file);
  };
  const firstOwner = (args) => {
    for (const hash of (tryGit(root, ['log', '--format=%H', ...args]) ?? '').split('\n').filter(Boolean)) {
      const owner = ownerOf(hash);
      if (owner) return owner;
    }
    return null;
  };
  for (const file of mentionedFiles(output, root, changed)) {
    const owner = firstOwner([`${base}..HEAD`, '--', file]);
    if (owner) add(owner, file, false);
  }
  if (!byTask.size) {
    const owner = firstOwner([`${base}..HEAD`]);
    if (owner) add(owner, null, true);
  }
  return [...byTask.values()];
}

/** The end of a gate's output, for the terminal only - it is never written to the queue. */
export function excerpt(output, lines = EXCERPT_LINES) {
  const clean = output.replace(ANSI, '').split(/\r?\n/).map((line) => line.trimEnd());
  const kept = clean.filter((line) => line.trim()).slice(-lines);
  return kept.map((line) => (line.length > 200 ? `${line.slice(0, 197)}...` : line)).join('\n');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Adds (or refreshes) the fix task of one suspect task. Returns its id. */
export function addFixTask(queue, suspect, failures, head, root) {
  const tasks = queue.doc.tasks ?? (queue.doc.tasks = []);
  const parentIndex = tasks.findIndex((t) => t?.id === suspect.id);
  const parent = tasks[parentIndex] ?? {};
  const isChild = (id) => typeof id === 'string' && id.length === suspect.id.length + 1 && id.startsWith(suspect.id);
  const existing = tasks.find((t) => t?.kind === 'fix' && t.status === 'todo' && isChild(t.id));
  const names = failures.map((f) => f.gate.name);
  const entry = existing ?? {
    id: derivedId(tasks.map((t) => t?.id), suspect.id),
    title: `Make the ${names.join(' and ')} gate${names.length > 1 ? 's' : ''} green after ${suspect.id}`,
    kind: 'fix',
    spec: parent.spec ?? null,
    depends_on: [],
    status: 'todo',
  };
  if (!entry.spec) delete entry.spec;
  entry.gates = [...new Set([...(existing?.gates ?? []), ...names])];
  const files = [...new Set([...(existing?.read ?? []), ...suspect.files])].slice(0, 10);
  if (files.length) entry.read = files;
  const why = suspect.guessed
    ? `No file changed by this work is named in the output; ${suspect.id} is the last task before the gate run.`
    : `The output names files that ${suspect.id} changed: ${suspect.files.map((f) => `\`${f}\``).join(', ')}.`;
  // No gate output goes into the queue: a committed state.yaml must never carry what a test printed (secrets,
  // tokens, data). The fix task reruns its gates and reads the error from there.
  const rerun = `node ${relative(root, fileURLToPath(import.meta.url))} ${relative(root, queue.dir)} --only ${entry.gates.join(',')}`;
  const failed = failures.map((f) => `the ${f.gate.name} gate (\`${f.command}\`)`).join(' and ');
  const hints = failures.filter((f) => f.gate.fix).map((f) => `Start with the autofix \`${f.gate.fix}\`.`);
  entry.scope = [
    `${failed[0].toUpperCase()}${failed.slice(1)} failed on ${head}. ${why}`,
    `See the error by running only these gates: \`${rerun}\` (the output of the gate run is also in ${failures.map((f) => f.log).join(', ')}, on this machine only).`,
    ...hints,
    `Find the cause in the changes of ${suspect.id} and fix the code. Do not delete, skip or weaken a test, an assertion, a type or a lint rule to get the gate green.`,
  ].join('\n');
  entry.done_when = failures.map((f) => `the ${f.gate.name} gate passes: \`${f.command}\``);
  if (!existing) {
    let at = parentIndex === -1 ? tasks.length : parentIndex + 1;
    while (at < tasks.length && typeof tasks[at]?.id === 'string' && tasks[at].id.startsWith(suspect.id)) at += 1;
    tasks.splice(at, 0, entry);
  }
  return entry.id;
}

function commitPrefix(prefix, names) {
  return prefix.replace(/<[^>]*>/g, names.join(','));
}

/** Queue files with an uncommitted change other than recorded commit hashes must not end up in the runner's commit. */
function assertCommittable(queues, root) {
  // The commit hashes spec-batch or the loop recorded after each task wait for the next commit of the file: this one.
  const dirty = queues.filter((q) => tryGit(root, ['status', '--porcelain', '--', q.path]) && uncommittedChange(q) !== 'hashes');
  if (dirty.length) {
    throw new GateError(`not recorded: ${dirty.map((q) => relative(root, q.path)).join(', ')} has uncommitted changes - commit them first`);
  }
}

/** Commits the state files of the queues as "<commit prefix>: <subject>". Returns the short hash, null without a change. */
function commitQueues(queues, root, config, subject) {
  const paths = queues.map((q) => relative(root, q.path));
  if (!tryGit(root, ['status', '--porcelain', '--', ...paths])) return null;
  for (const path of paths) if (tryGit(root, ['ls-files', '--error-unmatch', '--', path]) === null) git(root, ['add', '--', path]);
  const message = `${commitPrefix(config.queue?.commit_prefix ?? 'docs(<queue>)', queues.map((q) => q.name))}: ${subject}`;
  try {
    git(root, ['commit', '-m', message, '--', ...paths], { quiet: false });
  } catch {
    throw new GateError(`recorded in ${paths.join(', ')}, but the commit failed (pre-commit hook?) - commit it by hand`);
  }
  return git(root, ['rev-parse', '--short=9', 'HEAD']);
}

/**
 * Closes a fix task whose gates are already green. Returns the exit code: 0 closed, 1 still red (dispatch it). The
 * gates run without the retry: one green run closes the task, and the gate run at the end checks everything again.
 */
async function closeGreenFix(queue, id, { root, base, head, config, options }) {
  const task = queue.tasks.find((t) => t.id === id);
  if (!task) throw new GateError(`${queue.name}: no task ${id}`);
  if (task.kind !== 'fix' || task.status !== 'todo') throw new GateError(`${id} is not an open fix task (${task.kind}, ${task.status})`);
  const gates = task.gates.map((name) => [...config.gates, ...config.final].find((g) => g.name === name) ?? name);
  const unknown = gates.filter((g) => typeof g === 'string');
  if (unknown.length) throw new GateError(`${id}: unknown gate ${unknown.join(', ')}`);
  if (gates.some((g) => g.run.includes('<base>')) && !base) throw new GateError('a gate command uses <base>, but no base is known - pass --base <commit>');
  const v = queue.doc.verification;
  if (v?.status === 'red' && task.gates.every((name) => v.failed?.includes(name))) {
    const prefix = `${relative(root, queue.dir)}/`;
    const changed = tryGit(root, ['diff', '--name-only', v.commit]);
    if (changed !== null && changed.split('\n').every((path) => !path || path.startsWith(prefix))) {
      console.log(`RED ${id}: nothing changed since the red gate run on ${v.commit} - dispatch it`);
      return 1;
    }
  }
  const committed = config.queue?.committed !== false;
  if (committed) assertCommittable([queue], root);
  const results = await runAll(gates, { ...options, retry: false }, config.parallel);
  const red = results.filter((r) => !r.ok);
  if (red.length) {
    console.log(`RED ${id}: ${red.map((r) => `${r.gate.name} (output: ${r.log})`).join(', ')} - dispatch it`);
    return 1;
  }
  setFields(queue, id, ['status=done', `date=${today()}`, `note=Closed without a run: ${task.gates.join(', ')} already green on ${head}.`]);
  const commit = committed ? commitQueues([queue], root, config, `${id} closed, its gates are green on ${head}`) : null;
  console.log(`CLOSED ${id}: ${task.gates.join(', ')} already green on ${head}${commit ? ` (commit ${commit})` : ''}`);
  return 0;
}

/** Writes the result into the queues and commits them when the queue is committed. Returns a description. */
export function record(queues, results, suspects, { root, head, base, config }) {
  const failed = results.filter((r) => !r.ok);
  const status = failed.length ? 'red' : 'green';
  const committed = config.queue?.committed !== false;
  if (committed) assertCommittable(queues, root);
  const added = [...suspects.values()].map((group) => `${group.queue.name}/${addFixTask(group.queue, group.suspect, group.failures, head, root)}`);
  for (const queue of queues) {
    queue.doc.verification = { status, commit: head, date: today() };
    if (failed.length) {
      queue.doc.verification.failed = failed.map((r) => r.gate.name);
      // The next run has to start from here again, or work verified red would later be recorded green unseen.
      if (base) queue.doc.verification.since = base.slice(0, 9);
    }
    writeQueue(queue);
  }
  const commit = committed ? commitQueues(queues, root, config, `gates ${status} at ${head}`) : null;
  return { status, added, commit };
}

function parseArgs(argv) {
  const opts = { dirs: [], record: false, final: false, base: null, only: null, fix: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--record') opts.record = true;
    else if (arg === '--final') opts.final = true;
    else if (arg === '--base') opts.base = argv[++i];
    else if (arg === '--fix') opts.fix = argv[++i] ?? '';
    else if (arg === '--only') opts.only = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (arg.startsWith('--')) throw new GateError(`unknown option ${arg}`);
    else opts.dirs.push(arg);
  }
  if (!opts.dirs.length) throw new GateError('usage: gates.mjs <queue dir> [...] [--record] [--final] [--base <commit>] [--only a,b] | <queue dir> --fix <id>');
  if (opts.fix !== null && (!opts.fix || opts.dirs.length !== 1 || opts.record || opts.final || opts.only)) throw new GateError('usage: gates.mjs <queue dir> --fix <id> [--base <commit>]');
  if (opts.record && opts.only) throw new GateError('--record needs the full gate set - drop --only');
  return opts;
}

const seconds = (s) => (s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${s.toFixed(1)}s`);

export async function main(argv, { gatesFile, cwd = process.cwd() } = {}) {
  const opts = parseArgs(argv);
  const config = loadGates(gatesFile);
  const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new GateError('not inside a git repository');
  // git prints the real path of the repo (/private/var/... on macOS), so the queue paths have to be real as well.
  const real = (dir) => (existsSync(resolve(cwd, dir)) ? realpathSync(resolve(cwd, dir)) : resolve(cwd, dir));
  const queues = opts.dirs.map((dir) => readQueue(real(dir)));
  const broken = queues.filter((q) => q.error);
  if (broken.length) throw new GateError(broken.map((q) => `${q.dir}: ${q.error}`).join('\n'));

  const all = [...config.gates, ...config.final];
  const first = opts.only ? opts.only.map((name) => all.find((g) => g.name === name) ?? name) : config.gates;
  const unknown = first.filter((g) => typeof g === 'string');
  if (unknown.length) throw new GateError(`unknown gate ${unknown.join(', ')} - gates.json has ${all.map((g) => g.name).join(', ') || 'none'}`);
  if (!first.length && !(opts.final && config.final.length)) {
    console.log('No gates configured (verify.gates in .volante-kit/config.json) - nothing was run.');
    return 0;
  }

  const base = resolveBase(root, queues, { base: opts.base, fallbackRef: config.base });
  const needsBase = all.some((g) => g.run.includes('<base>'));
  if (needsBase && !base) throw new GateError('a gate command uses <base>, but no base is known - pass --base <commit>');
  const head = git(root, ['rev-parse', '--short=9', 'HEAD']);
  // The gates see the working tree; uncommitted changes of tracked files (someone else's work) are in it too.
  const queuePaths = new Set(queues.map((q) => relative(root, q.path)));
  const dirty = (tryGit(root, ['diff', '--name-only', 'HEAD']) ?? '').split('\n').filter((path) => path && !queuePaths.has(path));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  // A fresh directory only this user can read (mkdtemp: unique name, mode 0700), so no one can plant or read logs.
  const logDir = mkdtempSync(join(tmpdir(), `volante-kit-gates-${basename(root)}-${stamp}-`));
  // The repo the logs belong to: two repos with the same directory name would otherwise share the name prefix.
  writeFileSync(join(logDir, '.repo'), `${root}\n`);
  const options = { root, base, logDir, retry: config.retry !== false };

  if (opts.fix !== null) {
    try {
      return await closeGreenFix(queues[0], opts.fix, { root, base, head, config, options });
    } catch (error) {
      if (!(error instanceof GateError) || !/^(not )?recorded/.test(error.message)) throw error;
      console.error(error.message);
      return 3;
    }
  }

  const started = Date.now();
  const results = await runAll(first, options, config.parallel);
  let finalSkipped = false;
  if (opts.final && config.final.length) {
    if (results.every((r) => r.ok)) results.push(...(await runAll(config.final, options, config.parallel)));
    else finalSkipped = true;
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`Gates on ${head}${base ? ` (unverified work since ${base.slice(0, 9)})` : ''}: ${results.length - failed.length} green, ${failed.length} red, ${seconds((Date.now() - started) / 1000)}. Logs: ${logDir}`);

  if (dirty.length) {
    console.log(`WARN ${dirty.length} tracked files have uncommitted changes, so the gates checked the working tree, not ${head} alone: ${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', ...' : ''}`);
  }
  const groups = new Map();
  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.gate.name.padEnd(12)} ${seconds(result.seconds).padStart(7)}  ${result.command}`);
    if (result.flaky) console.log(`WARN ${result.gate.name} is flaky: red, then green on the retry - no fix task; first output: ${result.log.replace(/\.retry\.log$/, '.log')}`);
    if (!result.ok && options.retry) console.log('     red twice (the retry too)');
    if (result.ok) continue;
    const suspects = suspectsOf(result.output, { root, base, queues });
    console.log(suspects.length
      ? `     suspects: ${suspects.map((s) => `${s.queue.name}/${s.id}${s.guessed ? ' (last task of the range)' : ` (${s.files.join(', ')})`}`).join('; ')}`
      : '     no task of this work is a suspect - the gate was red before it (nothing changed since the base)');
    console.log(excerpt(result.output, 15).split('\n').map((line) => `     | ${line}`).join('\n'));
    for (const suspect of suspects) {
      const key = `${suspect.queue.name}/${suspect.id}`;
      if (!groups.has(key)) groups.set(key, { queue: suspect.queue, suspect: { ...suspect, files: [] }, failures: [] });
      const group = groups.get(key);
      group.failures.push(result);
      group.suspect.files = [...new Set([...group.suspect.files, ...suspect.files])];
      group.suspect.guessed = group.suspect.guessed && suspect.guessed;
    }
  }
  if (finalSkipped) console.log(`SKIP final gates (${config.final.map((g) => g.name).join(', ')}): the gates are red`);

  if (opts.record) {
    try {
      const outcome = record(queues, results, groups, { root, head, base, config });
      console.log(`Recorded ${outcome.status} in ${queues.map((q) => relative(root, q.path)).join(', ')}${outcome.commit ? ` (commit ${outcome.commit})` : ''}.`);
      if (outcome.added.length) console.log(`Fix tasks: ${outcome.added.join(', ')} - the loop takes them next.`);
    } catch (error) {
      if (!(error instanceof GateError)) throw error;
      console.error(error.message);
      return 3;
    }
  }
  return failed.length ? 1 : 0;
}

const entry = process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
if (entry === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`gates.mjs: ${error.message}`);
      process.exit(2);
    },
  );
}
