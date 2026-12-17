#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { KIT_VERSION, loadProject } from '../lib/config.mjs';
import { SKILLS, generate, manualEdits, readLock, safeTarget, sha256, writeFiles } from '../lib/generate.mjs';
import { initFiles } from '../lib/init.mjs';
import { applyPlan, planConfig, planRepo } from '../lib/migrate.mjs';
import { STATE_FILE, formatResult, lintQueue } from '../core/skills/spec-prep/queue.mjs';

const USAGE = `volante-kit ${KIT_VERSION} - a deterministic software factory loop for Claude Code: spec-prep, spec-batch, spec-run in every repo

  volante-kit init    [repo]                           create .volante-kit/ with values detected from the repo
  volante-kit diff    [repo] [--config <file>] [--full]  what sync would change (writes nothing)
  volante-kit sync    [repo] [--adopt]                 generate the skills from the core + .volante-kit/, write kit.lock
  volante-kit check   [repo] [--strict]                config valid, copies untouched and up to date
  volante-kit lint    [repo] [--config <file>]         validate every queue of the repo
  volante-kit migrate [repo] [--write]                 queues and config of format 1 or 2 -> 3 (dry run without --write)
  volante-kit migrate --config <file> [--write]        migrate only a config file and the addendum next to it
  volante-kit render  <config.json> <dir>              render the files into a directory (preview)
  volante-kit --version

repo defaults to the current directory. --config points to a config outside the repo, to see how the repo
would look with the kit before .volante-kit/ exists in it.`;

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function positional(args) {
  return args.filter((arg, i) => !arg.startsWith('--') && !(i > 0 && args[i - 1] === '--config'));
}

function repoArg(args) {
  return resolve(positional(args)[0] ?? '.');
}

function load(configPath) {
  if (!existsSync(configPath)) {
    throw new Error(`no config at ${configPath} - run \`volante-kit init\`, or try one with \`volante-kit diff --config <file>\``);
  }
  const project = loadProject(configPath);
  if (project.errors.length) throw new Error(`config ${configPath}:\n${project.errors.map((e) => `  - ${e}`).join('\n')}`);
  return project;
}

function projectConfigPath(repo, args) {
  return resolve(option(args, '--config') ?? join(repo, '.volante-kit', 'config.json'));
}

function writeTree(dir, files) {
  for (const file of files) {
    const full = join(dir, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content);
  }
}

function listFiles(dir, prefix) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name), `${prefix}/${entry.name}`) : [`${prefix}/${entry.name}`],
  );
}

function cmdInit(args) {
  const repo = repoArg(args);
  if (!existsSync(repo)) throw new Error(`${repo} does not exist`);
  const files = initFiles(repo);
  const existing = files.filter((file) => existsSync(join(repo, file.path)));
  if (existing.length) throw new Error(`${existing.map((f) => f.path).join(', ')} already exists - edit it instead`);
  for (const file of files) {
    const full = safeTarget(repo, file.path);
    if (!full) throw new Error(`${file.path}: path outside the repo (symlink) - refusing`);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content);
  }
  const config = JSON.parse(files[0].content);
  const shown = positional(args)[0] ?? '.';
  const hints = [];
  if (config.paths.skills === '.agents/skills' && !existsSync(join(repo, '.claude', 'skills'))) {
    hints.push('Skills go to .agents/skills. For Claude Code add a link: ln -s ../.agents/skills .claude/skills');
  }
  if (config.verify.gates.length) {
    hints.push(`Gates (run once at the end of a spec-batch run): ${config.verify.gates.map((g) => `${g.name} = ${g.run}`).join('; ')}`);
  } else {
    hints.push('No gates detected (typecheck, lint, test) - fill verify.gates yourself: [{ "name": "test", "run": "..." }].');
  }
  console.log(`Created ${files.map((f) => f.path).join(' and ')} in ${repo}

Next:
  1. Review .volante-kit/config.json (queue.root, commit.example, verify.gates) - keys are documented in config.schema.json.
  2. volante-kit diff ${shown}    see the files sync would create
  3. volante-kit sync ${shown}    generate the skills
  4. Commit .volante-kit/ together with the generated skills.${hints.length ? `\n\n${hints.join('\n')}` : ''}`);
  return 0;
}

function cmdRender([configPath, outDir]) {
  if (!configPath || !outDir) throw new Error('usage: volante-kit render <config.json> <dir>');
  const { config, addendum } = load(resolve(configPath));
  const files = generate(config, addendum);
  writeTree(resolve(outDir), files);
  console.log(files.map((f) => `  ${f.path}`).join('\n'));
  return 0;
}

function cmdDiff(args) {
  const repo = repoArg(args);
  const { config, addendum } = load(projectConfigPath(repo, args));
  const files = generate(config, addendum);
  const preview = mkdtempSync(join(tmpdir(), 'volante-kit-diff-'));
  writeTree(preview, files);
  const lines = files.map((file) => {
    const current = join(repo, file.path);
    if (!existsSync(current)) return `  new       ${file.path}`;
    return sha256(readFileSync(current, 'utf8')) === sha256(file.content) ? `  unchanged ${file.path}` : `  changed   ${file.path}`;
  });
  const produced = new Set(files.map((f) => f.path));
  const leftovers = SKILLS.flatMap((skill) =>
    listFiles(join(repo, config.paths.skills, skill), `${config.paths.skills}/${skill}`).filter((p) => !produced.has(p)),
  );
  console.log(`volante-kit ${KIT_VERSION} -> ${repo}\n${lines.join('\n')}`);
  if (leftovers.length) {
    console.log(`Skill files outside the core (sync removes them only if an earlier sync created them, untouched):\n${leftovers.map((p) => `  ${p}`).join('\n')}`);
  }
  for (const file of files.filter((f) => existsSync(join(repo, f.path)))) {
    const flags = args.includes('--full') ? [] : ['--stat'];
    spawnSync('git', ['--no-pager', 'diff', '--no-index', ...flags, join(repo, file.path), join(preview, file.path)], { stdio: 'inherit' });
  }
  console.log(`Preview: ${preview}`);
  return 0;
}

function cmdSync(args) {
  const repo = repoArg(args);
  if (args.includes('--config')) throw new Error('sync reads only the repo config (.volante-kit/config.json); use diff --config to preview');
  const { config, addendum } = load(projectConfigPath(repo, []));
  const adopt = args.includes('--adopt');
  const result = writeFiles(repo, generate(config, addendum), { adopt });
  if (result.problems.length && !result.written.length) {
    console.error(`Sync stopped:\n${result.problems.map((p) => `  - ${p}`).join('\n')}`);
    console.error('Move manual changes into volante-kit (or into .volante-kit/addendum.md); then --adopt overwrites the copies.');
    return 1;
  }
  if (result.problems.length) console.log(`Overwritten with --adopt:\n${result.problems.map((p) => `  - ${p}`).join('\n')}`);
  console.log(`volante-kit ${KIT_VERSION}: wrote ${result.written.length} files, removed ${result.removed.length}.`);
  return 0;
}

function cmdCheck(args) {
  const repo = repoArg(args);
  const problems = [];
  const warnings = [];
  const { config, addendum } = load(projectConfigPath(repo, []));
  const lock = readLock(repo);
  if (!lock) {
    problems.push('no .volante-kit/kit.lock - run volante-kit sync');
  } else {
    problems.push(...manualEdits(repo, lock));
    const fresh = Object.fromEntries(generate(config, addendum).map((f) => [f.path, sha256(f.content)]));
    const stale = [...new Set([...Object.keys(fresh), ...Object.keys(lock.files)])].filter((path) => fresh[path] !== lock.files[path]);
    if (stale.length && lock.kit === KIT_VERSION) {
      problems.push(`${stale.length} copies do not match .volante-kit/ (config or addendum changed without sync) - run volante-kit sync`);
    } else if (stale.length) {
      warnings.push(`copies come from volante-kit ${lock.kit}, this is ${KIT_VERSION} (${stale.length} files differ) - run volante-kit sync to upgrade`);
    }
  }
  for (const p of problems) console.log(`ERROR ${p}`);
  for (const w of warnings) console.log(`WARN  ${w}`);
  if (!problems.length && !warnings.length) console.log(`OK volante-kit ${lock.kit}`);
  return problems.length || (warnings.length && args.includes('--strict')) ? 1 : 0;
}

function cmdLint(args) {
  const repo = repoArg(args);
  const { config } = load(projectConfigPath(repo, args));
  const root = join(repo, config.queue.root);
  const dirs = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
  const queueFiles = [STATE_FILE, 'state.md', 'stan.md'];
  const queues = dirs.filter((e) => queueFiles.some((file) => existsSync(join(root, e.name, file)))).map((e) => e.name).sort();
  const results = queues.map((name) => [name, lintQueue(join(root, name), { crossDeps: config.queue.cross_deps })]);
  for (const [name, result] of results) console.log(formatResult(`${config.queue.root}/${name}`, result));
  const failed = results.filter(([, r]) => r.errors.length).length;
  const rows = results.reduce((sum, [, r]) => sum + r.rows, 0);
  console.log(`\n${queues.length} queues, ${rows} rows, ${failed} with errors.`);
  return failed ? 1 : 0;
}

function cmdMigrate(args) {
  const write = args.includes('--write');
  const configArg = option(args, '--config');
  let plan;
  let base;
  let resolvePath;
  let backupDir;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  if (configArg) {
    const file = resolve(configArg);
    base = dirname(file);
    plan = planConfig(base, basename(file));
    resolvePath = (path) => join(base, path);
    backupDir = `migrate-backup-${stamp}`;
  } else {
    base = repoArg(args);
    if (!existsSync(join(base, '.volante-kit', 'config.json'))) throw new Error(`no ${join(base, '.volante-kit', 'config.json')}`);
    plan = planRepo(base);
    resolvePath = (path) => safeTarget(base, path);
    backupDir = `.volante-kit/migrate-backup-${stamp}`;
  }
  console.log(`volante-kit ${KIT_VERSION} migrate${write ? '' : ' (dry run)'} -> ${base}`);
  for (const op of plan.ops) {
    const target = op.dest === null ? ' (removed)' : op.src === op.dest ? '' : ` -> ${basename(op.dest)}`;
    console.log(`  ${op.src}${target}: ${op.what}`);
  }
  for (const note of plan.notes ?? []) console.log(`  i ${note}`);
  for (const problem of plan.problems) console.log(`  ! ${problem}`);
  for (const problem of plan.blocking) console.log(`  ERROR ${problem}`);
  if (plan.blocking.length) {
    console.log('\nNothing was written: fix the config first (it has to be valid after migration).');
    return 1;
  }
  if (!plan.ops.length) {
    console.log('Nothing to migrate.');
    return plan.problems.length ? 1 : 0;
  }
  if (!write) {
    console.log(`\nNothing was written. With --write the originals are first copied to ${backupDir}/.`);
    return 0;
  }
  applyPlan(plan.ops, { resolve: resolvePath, backupDir });
  console.log(`\nMigrated ${plan.ops.length} files. Originals: ${join(base, backupDir)} (delete it once you have checked the result).`);
  if (!configArg) console.log(`Next: volante-kit sync ${positional(args)[0] ?? '.'} (regenerates the skills for format 3), then review and commit.`);
  return plan.problems.length ? 1 : 0;
}

const COMMANDS = { init: cmdInit, render: cmdRender, diff: cmdDiff, sync: cmdSync, check: cmdCheck, lint: cmdLint, migrate: cmdMigrate };

const [command, ...rest] = process.argv.slice(2);
if (command === '--version' || command === '-v') {
  console.log(KIT_VERSION);
  process.exit(0);
}
if (!COMMANDS[command]) {
  console.log(USAGE);
  process.exit(command && !['help', '--help', '-h'].includes(command) ? 2 : 0);
}
try {
  process.exit(COMMANDS[command](rest));
} catch (error) {
  console.error(`volante-kit ${command}: ${error.message}`);
  process.exit(2);
}
