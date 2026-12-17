import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, loadProject, validateConfig } from '../lib/config.mjs';
import { generate, insideRepo, manualEdits, readLock, sha256, writeFiles } from '../lib/generate.mjs';

const example = (name) => loadProject(join(KIT_ROOT, 'examples', name, 'config.json'));
const byPath = (files) => Object.fromEntries(files.map((f) => [f.path, f.content]));
const filesOf = (name) => {
  const { config, addendum } = example(name);
  return byPath(generate(config, addendum));
};

test('every example renders without leftover tags', () => {
  for (const name of readdirSync(join(KIT_ROOT, 'examples'))) {
    const { config, addendum } = example(name);
    for (const file of generate(config, addendum)) {
      assert.doesNotMatch(file.content, /\{\{|\}\}/, `${name}: ${file.path}`);
    }
  }
});

test('generated files contain no format 1 keywords', () => {
  const old = /\b(stan\.md|otwarte\.md|zasady\.md|zrobione|zablokowane|czeka|do commita|Zalezy od|Gotowe, gdy)\b/;
  for (const name of readdirSync(join(KIT_ROOT, 'examples'))) {
    for (const [path, content] of Object.entries(filesOf(name))) {
      if (!path.endsWith('.mjs')) assert.doesNotMatch(content, old, `${name}: ${path}`);
    }
  }
});

test('committed and local queues get different commit rules', () => {
  const committed = filesOf('monorepo-batch')['.agents/skills/spec-run/SKILL.md'];
  const local = filesOf('local-queue')['.claude/skills/spec-run/SKILL.md'];
  assert.match(committed, /SEPARATE commit/);
  assert.doesNotMatch(committed, /is not tracked by git/);
  assert.match(local, /`\.scratch\/` is not tracked by git/);
  assert.doesNotMatch(local, /SEPARATE commit/);
  assert.match(local, /`\.\.\/design-docs`/, 'read-only paths go into the hard rules');
  assert.match(local, /No real `claude -p`/, 'the project addendum goes into the hard rules');
});

test('acceptance covers every outcome of a run, including a task left todo behind a decision', () => {
  const committed = filesOf('monorepo-batch')['.agents/skills/spec-batch/SKILL.md'];
  const local = filesOf('local-queue')['.claude/skills/spec-batch/SKILL.md'];
  assert.match(committed, /`blocked`, or `todo` behind a new user task: exactly one commit/);
  assert.match(local, /`blocked`, `uncommitted`, or `todo` behind a new user task: none/);
  assert.match(filesOf('monorepo-batch')['.agents/skills/spec-run/SKILL.md'], /then commit only the queue files/);
});

test('run mode: tasks defer verification, the gates run once at the end with a repair loop', () => {
  const files = filesOf('monorepo-batch');
  const batch = files['.agents/skills/spec-batch/SKILL.md'];
  const run = files['.agents/skills/spec-run/SKILL.md'];
  const loop = files['.agents/skills/spec-run/spec-run-loop.sh'];
  assert.match(batch, /Verify the run/);
  assert.match(batch, /node \.agents\/skills\/spec-prep\/gates\.mjs <queue directories> --record --base <run start> --final/);
  assert.match(batch, /all at the same time/, 'parallel gates');
  assert.match(batch, /green the second time = flaky/);
  assert.match(batch, /At most\s+two repair rounds/);
  assert.doesNotMatch(batch, /or the next task\s+belongs to another spec/);
  assert.match(run, /Verification: deferred to the gate run/);
  assert.match(run, /`lint`: `pnpm exec nx affected -t lint --base=<base>`/);
  assert.match(run, /never delete, skip or weaken a test/);
  assert.match(loop, /gates\.mjs" "\$queue" --record --base "\$start" --final/);
  assert.match(loop, /Verification: deferred/);
  assert.doesNotMatch(loop, /point="spec"/);
});

test('spec mode verifies at spec boundaries too; task mode verifies in every run', () => {
  const spec = filesOf('local-queue');
  assert.match(spec['.claude/skills/spec-batch/SKILL.md'], /or the next task\s+belongs to another spec/);
  assert.match(spec['.claude/skills/spec-run/spec-run-loop.sh'], /point="spec"/);
  const task = filesOf('branch-per-queue');
  const batch = task['.claude/skills/spec-batch/SKILL.md'];
  assert.doesNotMatch(batch, /Verify the run/);
  assert.doesNotMatch(batch, /Verification: deferred/);
  assert.match(task['.claude/skills/spec-run/SKILL.md'], /Run the gates before the commit/);
  assert.doesNotMatch(task['.claude/skills/spec-run/spec-run-loop.sh'], /--record/);
  assert.match(batch, /`spec\/<queue>`/, 'branch per queue');
});

test('gates.json carries the gates for the copied runner', () => {
  const gates = JSON.parse(filesOf('monorepo-batch')['.agents/skills/spec-prep/gates.json']);
  assert.deepEqual(gates.gates.map((g) => g.name), ['typecheck', 'lint', 'test']);
  assert.equal(gates.gates[1].fix, 'pnpm exec nx affected -t lint --base=<base> --fix');
  assert.deepEqual(gates.final, [{ name: 'pre-pr', run: 'bash scripts/pre-pr-gates.sh' }]);
  assert.equal(gates.parallel, true);
  assert.equal(gates.retry, true, 'a red gate is retried once by default');
  assert.equal(gates.base, 'origin/staging');
  assert.deepEqual(gates.queue, { committed: true, commit_prefix: 'docs(<area>)' });
  assert.deepEqual(JSON.parse(filesOf('minimal')['.claude/skills/spec-prep/gates.json']).gates, []);
});

test('the state lives in state.yaml; checks are tasks, not a file', () => {
  for (const name of readdirSync(join(KIT_ROOT, 'examples'))) {
    for (const [path, content] of Object.entries(filesOf(name))) {
      if (path.endsWith('.mjs') || path.endsWith('.json')) continue;
      assert.doesNotMatch(content, /\bstate\.md\b/, `${name}: ${path}`);
      if (path.endsWith('.md')) assert.doesNotMatch(content.replace(/"`checks\.md` has an item"/g, ''), /checks\.md/, `${name}: ${path}`);
    }
  }
  const files = filesOf('minimal');
  assert.ok(files['.claude/skills/spec-prep/templates/state.yaml']);
  assert.equal(files['.claude/skills/spec-prep/templates/checks.md'], undefined);
  assert.match(files['.claude/skills/spec-run/SKILL.md'], /kind: check/);
});

test('branch report only with a branch per queue; general rules in every repo', () => {
  const batch = filesOf('monorepo-batch');
  const perQueue = filesOf('branch-per-queue');
  assert.match(perQueue['.claude/skills/spec-batch/SKILL.md'], /git log --oneline main\.\.HEAD/);
  assert.doesNotMatch(batch['.agents/skills/spec-batch/SKILL.md'], /git log --oneline main\.\.HEAD/);
  for (const run of [batch['.agents/skills/spec-run/SKILL.md'], perQueue['.claude/skills/spec-run/SKILL.md']]) {
    assert.match(run, /in slices/);
    assert.match(run, /new\s+files first `git add -- <paths>`/);
  }
  assert.match(perQueue['.claude/skills/spec-run/SKILL.md'], /\| a change to the repo rules .*`CLAUDE\.md`/);
  assert.match(perQueue['.claude/skills/spec-prep/SKILL.md'], /new files first\s+`git add -- <paths>`/, 'spec-prep adds new queue files before committing');
});

test('the content language comes from the config', () => {
  assert.match(filesOf('branch-per-queue')['.claude/skills/spec-run/SKILL.md'], /commit messages in\s+Polish;/);
  assert.match(filesOf('minimal')['.claude/skills/spec-run/SKILL.md'], /commit messages in\s+English;/);
});

test('the Review section of the addendum lands in review.md as "This repo"', () => {
  const review = filesOf('branch-per-queue')['.claude/skills/spec-batch/references/review.md'];
  assert.match(review, /## This repo/);
  assert.match(review, /POST allow-list/);
  assert.doesNotMatch(filesOf('minimal')['.claude/skills/spec-batch/references/review.md'], /This repo/);
});

function fakeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'vk-repo-'));
  mkdirSync(join(repo, '.volante-kit'));
  const config = { format: 3, queue: { root: '.ai/specs', example: 'demo' }, commit: { example: 'feat(demo): ... (<id>)' } };
  writeFileSync(join(repo, '.volante-kit', 'config.json'), JSON.stringify(config));
  return repo;
}

test('a run edits with Edit and Write and keeps commands separate, so permission rules let it through', () => {
  for (const path of ['.agents/skills/spec-run/SKILL.md', '.claude/agents/spec-run.md']) {
    assert.match(filesOf('monorepo-batch')[path], /Change files with Edit and Write, not through the shell/, path);
  }
});

test('a finished stage points to a fresh session; the loop runs the spec-run agent', () => {
  const files = filesOf('monorepo-batch');
  assert.match(files['.agents/skills/spec-prep/SKILL.md'], /otherwise `\/clear` and then\s+`\/spec-batch <queue>`/);
  const batch = files['.agents/skills/spec-batch/SKILL.md'];
  assert.match(batch, /so run `\/clear` before a new\s+topic/);
  assert.match(batch, /gates\.mjs <queue directory> --fix <id> --base <run start>/);
  assert.match(files['.agents/skills/spec-run/spec-run-loop.sh'], /claude -p "\$prompt" --agent spec-run/);
});

test('the code review: on request or after every run, by a reviewer that only reports, findings become tasks', () => {
  const auto = filesOf('monorepo-batch')['.agents/skills/spec-batch/SKILL.md'];
  const ask = filesOf('minimal')['.claude/skills/spec-batch/SKILL.md'];
  const section = (text) => text.slice(text.indexOf('\n## Review\n'), text.indexOf('\n## Stop\n'));
  assert.match(section(auto), /`review\.mode: auto`/);
  assert.match(section(auto), /--since <run start>/, 'an automatic review covers its run');
  assert.doesNotMatch(section(ask), /review\.mode: auto|--since/);
  for (const text of [auto, ask]) {
    assert.match(text, /\[task limit\] \[review\]/);
    assert.match(section(text), /queue\.mjs files <queue directories>/);
    assert.match(section(text), /`confirmed`: a `task` with status `todo`/);
  }
  assert.match(section(auto), /code review, <n> tasks/);
  assert.doesNotMatch(section(filesOf('local-queue')['.claude/skills/spec-batch/SKILL.md']), /git commit/, 'a local queue is not committed');
});

test('the reviewer reads the rules first: the addendum, the repo rules, the specs', () => {
  const review = filesOf('monorepo-batch')['.agents/skills/spec-batch/references/review.md'];
  assert.match(review, /its business rules\s+and risks/);
  assert.match(review, /After the trial ends a trainer can read/);
  assert.match(review, /"Hard rules of\s+this repo" in `\.agents\/skills\/spec-run\/SKILL\.md`/);
  assert.match(review, /sections 1-4/);
  assert.match(review, /The reviewer changes nothing/);
  const bare = filesOf('minimal')['.claude/skills/spec-batch/references/review.md'];
  assert.match(bare, /no review rules of its own/);
  assert.doesNotMatch(bare, /Hard rules of/);
});

test('sync writes the lock; a manual edit of a copy is detected and blocks the next sync', () => {
  const repo = fakeRepo();
  const { config, addendum } = loadProject(join(repo, '.volante-kit', 'config.json'));
  const first = writeFiles(repo, generate(config, addendum));
  assert.equal(first.problems.length, 0);
  const lock = readLock(repo);
  assert.equal(Object.keys(lock.files).length, first.written.length);
  assert.deepEqual(manualEdits(repo, lock), []);

  const skill = join(repo, '.claude/skills/spec-run/SKILL.md');
  writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nlocal fix\n`);
  assert.deepEqual(manualEdits(repo, lock), ['.claude/skills/spec-run/SKILL.md: edited by hand']);

  const blocked = writeFiles(repo, generate(config, addendum));
  assert.equal(blocked.written.length, 0);
  assert.match(blocked.problems.join(), /edited by hand/);
  assert.match(readFileSync(skill, 'utf8'), /local fix/, 'sync never loses a manual change silently');

  const adopted = writeFiles(repo, generate(config, addendum), { adopt: true });
  assert.ok(adopted.written.length > 0);
  assert.doesNotMatch(readFileSync(skill, 'utf8'), /local fix/);
});

test('sync never writes or deletes outside the repo, even with --adopt', () => {
  const repo = fakeRepo();
  const victim = join(mkdtempSync(join(tmpdir(), 'vk-victim-')), 'important.txt');
  writeFileSync(victim, 'do not touch');
  const relative = join('..', '..', victim);
  writeFileSync(join(repo, '.volante-kit', 'kit.lock'), JSON.stringify({ kit: '0.0.0', files: { [relative]: 'x', [victim]: 'y' } }));
  const { config, addendum } = loadProject(join(repo, '.volante-kit', 'config.json'));
  const result = writeFiles(repo, generate(config, addendum), { adopt: true });
  assert.equal(result.written.length, 0);
  assert.match(result.problems.join(), /outside the repo/);
  assert.equal(readFileSync(victim, 'utf8'), 'do not touch');
  assert.equal(insideRepo(repo, '.claude/skills/x.md'), true);
  assert.equal(insideRepo(repo, '../x.md'), false);
  assert.equal(insideRepo(repo, '/etc/passwd'), false);
});

test('a symlinked directory outside the repo stops sync; a symlink inside the repo works', () => {
  const outsideDir = mkdtempSync(join(tmpdir(), 'vk-outside-'));
  const evil = fakeRepo();
  symlinkSync(outsideDir, join(evil, '.claude'));
  const evilProject = loadProject(join(evil, '.volante-kit', 'config.json'));
  const refused = writeFiles(evil, generate(evilProject.config, evilProject.addendum), { adopt: true });
  assert.equal(refused.written.length, 0);
  assert.match(refused.problems.join(), /\.claude\/agents\/spec-run\.md: path outside the repo/);
  assert.deepEqual(readdirSync(outsideDir), [], 'nothing was created outside the repo');

  const dangling = fakeRepo();
  mkdirSync(join(dangling, '.claude', 'agents'), { recursive: true });
  symlinkSync(join(outsideDir, 'missing.md'), join(dangling, '.claude', 'agents', 'spec-run.md'));
  assert.equal(insideRepo(dangling, '.claude/agents/spec-run.md'), false, 'a file symlink is rejected');

  const ok = fakeRepo();
  mkdirSync(join(ok, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(ok, '.claude'));
  symlinkSync('../.agents/skills', join(ok, '.claude', 'skills'));
  const okProject = loadProject(join(ok, '.volante-kit', 'config.json'));
  const written = writeFiles(ok, generate(okProject.config, okProject.addendum));
  assert.deepEqual(written.problems, []);
  assert.ok(existsSync(join(ok, '.agents', 'skills', 'spec-run', 'SKILL.md')), 'writes through a symlink inside the repo');
});

test('a config path that leaves the repo is rejected', () => {
  const base = { format: 3, queue: { root: '.ai/specs', example: 'demo' }, commit: { example: 'x' } };
  for (const bad of ['../outside', 'a/../../b', '/abs', 'a\\b', '~/x']) {
    assert.notDeepEqual(validateConfig({ ...base, paths: { skills: bad } }), [], bad);
    assert.notDeepEqual(validateConfig({ ...base, queue: { ...base.queue, root: bad } }), [], bad);
  }
  assert.deepEqual(validateConfig({ ...base, paths: { skills: '.agents/skills' } }), []);
});

test('sync does not overwrite a foreign skill with the same name without --adopt', () => {
  const repo = fakeRepo();
  const foreign = join(repo, '.claude/skills/spec-run/SKILL.md');
  mkdirSync(join(repo, '.claude/skills/spec-run'), { recursive: true });
  writeFileSync(foreign, 'old version of the skill');
  const { config, addendum } = loadProject(join(repo, '.volante-kit', 'config.json'));
  const result = writeFiles(repo, generate(config, addendum));
  assert.equal(result.written.length, 0);
  assert.match(result.problems.join(), /does not come from volante-kit/);
  assert.equal(readFileSync(foreign, 'utf8'), 'old version of the skill');
  assert.equal(existsSync(join(repo, '.volante-kit', 'kit.lock')), false);
});

test('copies no longer produced are removed only when untouched', () => {
  const repo = fakeRepo();
  const { config, addendum } = loadProject(join(repo, '.volante-kit', 'config.json'));
  writeFiles(repo, generate(config, addendum));
  const lockPath = join(repo, '.volante-kit', 'kit.lock');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const old = '.claude/skills/spec-prep/templates/stan.md';
  writeFileSync(join(repo, old), 'generated by an older kit');
  lock.files[old] = sha256('generated by an older kit');
  writeFileSync(lockPath, JSON.stringify(lock));
  const result = writeFiles(repo, generate(config, addendum));
  assert.deepEqual(result.removed, [old]);
  assert.equal(existsSync(join(repo, old)), false);
});

test('a dispatched run makes one commit and loads its task with one call; the subagent carries the skill', () => {
  const files = filesOf('monorepo-batch');
  const batch = files['.agents/skills/spec-batch/SKILL.md'];
  const run = files['.agents/skills/spec-run/SKILL.md'];
  const agent = files['.claude/agents/spec-run.md'];
  const loop = files['.agents/skills/spec-run/spec-run-loop.sh'];
  assert.match(batch, /`Commit hash: recorded by the orchestrator`/);
  assert.match(batch, /`done`: exactly one - the task commit/);
  assert.match(batch, /node \.agents\/skills\/spec-prep\/queue\.mjs set <queue directory> <id> commit=/);
  assert.match(batch, /changes <queue directory>` prints\s+`hashes`/);
  assert.match(run, /node \.agents\/skills\/spec-prep\/queue\.mjs show \.ai\/specs\/<queue> <id>/);
  assert.match(run, /this is your only commit/);
  assert.match(run, /no tests \(not even\s+the ones you wrote\), no typecheck, no lint or check, no build/);
  assert.match(loop, /Commit hash: recorded by the orchestrator/);
  assert.match(loop, /run nothing a gate runs: no tests, no typecheck, no lint or check, no build/);
  // The agent holds the skill as rendered, without the skill's own frontmatter.
  const body = run.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^\s*<!--[^\n]*-->\n/, '').trim();
  assert.ok(agent.includes(body), 'the whole skill is in the agent');
  assert.equal((agent.match(/^name: /gm) ?? []).length, 1, 'one frontmatter');
  assert.match(agent, /so do not read that\s+file/);
  const local = filesOf('local-queue')['.claude/skills/spec-run/spec-run-loop.sh'];
  assert.doesNotMatch(local, /commit_hashes/, 'a local queue has nothing to commit');
});

test('Read is planned precisely and read in one turn', () => {
  const files = filesOf('monorepo-batch');
  const prep = files['.agents/skills/spec-prep/SKILL.md'];
  const template = files['.agents/skills/spec-prep/templates/spec.md'];
  const run = files['.agents/skills/spec-run/SKILL.md'];
  assert.match(prep, /`Read` is the map of the task, found while planning/);
  assert.match(prep, /every caller that has to follow the change/);
  assert.match(prep, /fill each task's `Read` by\s+searching it/);
  assert.match(template, /^- `<path\/to\/file>`: `<function>`, `<Type>` \(l\. ~<n>\) - changes here$/m);
  assert.match(template, /a caller that follows the change/);
  assert.match(template, /the existing test\s+to model on and its helpers/);
  assert.match(run, /all of it in ONE\s+turn/);
  assert.match(run, /do not search for them again/);
});

test('the commit skill: on a cheap model in a fork, the language and the subject pattern from the config', () => {
  const polish = filesOf('branch-per-queue')['.claude/skills/commit/SKILL.md'];
  const english = filesOf('monorepo-batch')['.agents/skills/commit/SKILL.md'];
  assert.match(polish, /^model: haiku$/m);
  assert.match(polish, /^context: fork$/m);
  assert.doesNotMatch(polish, /disable-model-invocation/, 'the agent calls it itself when the user asks to commit');
  assert.match(polish, /Write the message in Polish\./);
  assert.match(polish, /`<Area>: <what> \(<id>\)`/);
  assert.match(english, /Write the message in English\./);
  assert.match(english, /`feat\(mobile\): \.\.\. \(<id>\)`/);
  assert.match(english, /no `Co-Authored-By`/, 'the user is the only author even when task commits name the model');
});
