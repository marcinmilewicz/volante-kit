import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadProject } from '../lib/config.mjs';
import { safeTarget } from '../lib/generate.mjs';
import { applyPlan, gateName, migrateAddendumText, migrateConfig, migrateSpecText, migrateVerify, planRepo } from '../lib/migrate.mjs';
import { lintQueue, readQueue } from '../core/skills/spec-prep/queue.mjs';

const OLD_STATE = `# Stan zadań - demo

Kolejka dla skilla \`spec-run\`. Statusy: \`todo\`, \`zrobione\` - znaczenie w skillu.

| Id | Spec | Zadanie | Zależy od | Status | Data | Commit | Notatka |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T01-01 | 01-a.md | Pierwsze | brak | zrobione | 2026-11-01 | abc1234 | Do sprawdzenia: \`otwarte.md\` T01-01. |
| T01-01a | - | Decyzja: kolor | - | czeka | - | - | warianty a/b |
| T01-02 | 01-a.md | Drugie | T01-01, T01-01a | todo | - | - | kod \`a | b\` |
| T01-03 | 01-a.md | Trzecie | brak | do commita | - | - | hook |
| T01-04 | 01-a.md | Czwarte | brak | zablokowane | - | - | - |
`;

const OLD_SPEC = `# 01. Demo

Data: 2026-11-01
Źródło: rozmowa
Zależy od: brak

## 1. Cel

Cel.

## 2. Mapa

## 3. Zasady wspólne

## 4. Decyzje zapisane

## 5. Zadania

### T01-01 Pierwsze

Zależy od: brak
Czytaj: \`a.ts\`
Zakres: tylko a.
Gotowe, gdy:

- test przechodzi, wpis w \`stan.md\`.

\`\`\`
Zakres: w bloku kodu zostaje
\`\`\`

### T01-02 Drugie

Zalezy od: T01-01

### T01-03 Trzecie

### T01-04 Czwarte

## 6. Kryteria ukończenia speca
`;

function repoWith(config, files) {
  const repo = mkdtempSync(join(tmpdir(), 'vk-migrate-'));
  mkdirSync(join(repo, '.volante-kit'));
  writeFileSync(join(repo, '.volante-kit', 'config.json'), JSON.stringify(config));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return repo;
}

const migrate = (repo) => {
  const plan = planRepo(repo);
  applyPlan(plan.ops, { resolve: (path) => safeTarget(repo, path), backupDir: '.volante-kit/migrate-backup-test' });
  return plan;
};

test('config: formats 1 and 2 become 3, verify commands become named gates', () => {
  const one = migrateConfig({ format: 1, rules_file: 'AGENTS.md', language: { diacritics: false }, queue: { root: 'x', unit: 'katalog', example: 'a' } });
  assert.equal(one.format, 3);
  assert.deepEqual(one.language, { content: 'Polish without diacritics' });
  assert.equal(one.queue.unit, 'queue');
  assert.deepEqual(Object.keys(one).slice(0, 3), ['format', 'rules_file', 'language'], 'language stays near the top');
  assert.deepEqual(one.verify, { mode: 'spec', gates: [] }, 'format 1 and 2 defaulted to per-spec batches');

  const two = migrateConfig({
    format: 2,
    queue: { root: 'x', example: 'a' },
    verify: { mode: 'task', task: ['npm run typecheck', 'npm run check', 'npm test'], final: ['npm run typecheck', 'bash scripts/pre-pr-gates.sh'] },
  });
  assert.deepEqual(two.verify, {
    mode: 'task',
    gates: [
      { name: 'typecheck', run: 'npm run typecheck' },
      { name: 'check', run: 'npm run check' },
      { name: 'test', run: 'npm test' },
    ],
    final: [{ name: 'pre-pr-gates', run: 'bash scripts/pre-pr-gates.sh' }],
  });
  const batch = migrateVerify({ mode: 'batch', task: ['pnpm affected:test'], batch: ['pnpm affected:test', 'pnpm affected:lint'] });
  assert.deepEqual(batch, { mode: 'spec', gates: [{ name: 'test', run: 'pnpm affected:test' }, { name: 'lint', run: 'pnpm affected:lint' }] });
  assert.equal(migrateConfig({ format: 3 }), null, 'format 3 is left alone');
});

test('gate names from commands', () => {
  assert.equal(gateName('pnpm exec nx run-many -t typecheck'), 'typecheck');
  assert.equal(gateName('cargo clippy -- -D warnings'), 'lint');
  assert.equal(gateName('uv run pytest -q'), 'test');
  assert.equal(gateName('scripts/check.sh'), 'check');
  assert.equal(gateName('make'), 'make');
});

test('format 1 text rewrites: keywords change, prose and code blocks stay', () => {
  assert.equal(migrateAddendumText('## Twarde zakazy\n- a `stan.md`\n## Przegląd\n'), '## Hard rules\n- a `state.yaml`\n## Review\n');
  const { text } = migrateSpecText(OLD_SPEC);
  for (const line of ['## 1. Goal', '## 3. Shared rules', '## 6. Completion criteria', 'Depends on: none', 'Depends on: T01-01', 'Read: `a.ts`', 'Scope: tylko a.', 'Done when:', 'Source: rozmowa']) {
    assert.ok(text.includes(line), line);
  }
  assert.match(text, /```\nZakres: w bloku kodu zostaje\n```/);
});

test('a format 1 repo migrates to a valid format 3 repo, with a backup of the originals', () => {
  const repo = repoWith(
    { format: 1, rules_file: 'CLAUDE.md', language: { diacritics: true }, queue: { root: 'docs/specs', unit: 'katalog', example: 'demo' }, commit: { example: 'feat: ... (<id>)' }, verify: { mode: 'task', task: ['npm test'] } },
    {
      '.volante-kit/zasady.md': '# demo - dopisek\n\n## Twarde zakazy\n\n- nic w `stan.md`\n\n## Odbiór\n\n- x\n',
      'docs/specs/demo/stan.md': OLD_STATE,
      'docs/specs/demo/otwarte.md': '# Do sprawdzenia - demo\n\nStary wstep.\n\n## T01-01 - Pierwsze (2026-11-01)\n\n- [ ] Do sprawdzenia: ekran.\n- [x] Do sprawdzenia: stare.\n',
      'docs/specs/demo/01-a.md': OLD_SPEC,
    },
  );
  const plan = migrate(repo);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(plan.notes, ['.volante-kit/config.json: verify.mode stays "task" (the behavior you had); set "run" to run the gates once per spec-batch run']);

  const project = loadProject(join(repo, '.volante-kit', 'config.json'));
  assert.deepEqual(project.errors, []);
  assert.deepEqual(project.config.verify.gates, [{ name: 'test', run: 'npm test' }]);
  assert.match(readFileSync(join(repo, '.volante-kit', 'addendum.md'), 'utf8'), /## Hard rules\n\n- nic w `state\.yaml`\n\n## Acceptance/);

  const queue = join(repo, 'docs', 'specs', 'demo');
  assert.deepEqual(readdirSync(queue).sort(), ['01-a.md', 'state.yaml']);
  const result = lintQueue(queue);
  assert.deepEqual(result.errors, []);
  const tasks = readQueue(queue).tasks;
  assert.deepEqual(tasks.map((t) => `${t.id} ${t.kind} ${t.status}`), [
    'T01-01 task done',
    'T01-01a decision waiting',
    'T01-01b check waiting',
    'T01-02 task todo',
    'T01-03 task uncommitted',
    'T01-04 task blocked',
  ]);
  const check = tasks[2];
  assert.equal(check.title, 'Pierwsze');
  assert.deepEqual(check.done_when, ['ekran.'], 'only open items are carried over, after the derived entries of T01-01');
  assert.equal(tasks[1].title, 'kolor');
  assert.deepEqual(tasks[3].depends_on, ['T01-01', 'T01-01a']);
  assert.equal(tasks[3].note, 'kod `a | b`', 'a pipe in code survives');
  assert.match(readFileSync(join(queue, 'state.yaml'), 'utf8'), /^# Task state - demo\n/);
  assert.match(readFileSync(join(queue, '01-a.md'), 'utf8'), /wpis w `state\.yaml`/);

  const backup = join(repo, '.volante-kit', 'migrate-backup-test');
  assert.equal(readFileSync(join(backup, 'docs', 'specs', 'demo', 'stan.md'), 'utf8'), OLD_STATE);
  assert.ok(existsSync(join(backup, 'docs', 'specs', 'demo', 'otwarte.md')));
  assert.ok(existsSync(join(backup, '.volante-kit', 'zasady.md')));
  assert.deepEqual(planRepo(repo).ops, [], 'a second run has nothing to do');
});

const STATE_2 = `# Task state - demo

| Id | Spec | Task | Depends on | Status | Date | Commit | Note |
| -- | -- | -- | -- | -- | -- | -- | -- |
| T01-01 | 01-a.md | First | none | done | 2026-11-01 | abc1234 | See \`checks.md\` T01-01; uses a \\| b. |
| T01-01a | - | User: add the API key | - | waiting | - | - | in 1Password |
| T01-01b | - | Session: try it live | - | waiting | - | - | - |
| T01-02 | 01-a.md | Second | T01-01a | todo | - | - | - |
`;

test('a format 2 queue: prefixes become kinds, checks.md items become check tasks', () => {
  const repo = repoWith(
    { format: 2, queue: { root: '.ai/specs', example: 'demo' }, commit: { example: 'x' } },
    {
      '.volante-kit/addendum.md': '## Verification\n\n- UI: steps in `checks.md`, rows in `state.md`.\n',
      '.ai/specs/demo/state.md': STATE_2,
      '.ai/specs/demo/checks.md': '# To check - demo\n\n## T01-02 - The form (2026-11-02)\n\n- [ ] Check: the form on a phone.\n- [ ] Check: dark mode.\n\n## Before launch (2026-11-03)\n\n- [ ] Check: DNS.\n',
      '.ai/specs/demo/01-a.md': '# 01\n\nState lives in `state.md`.\n\n### T01-01 First\n\n### T01-02 Second\n',
    },
  );
  const plan = migrate(repo);
  assert.match(plan.problems.join('\n'), /addendum\.md: mentions checks\.md/);
  const queue = join(repo, '.ai', 'specs', 'demo');
  assert.deepEqual(lintQueue(queue).errors, []);
  const tasks = readQueue(queue).tasks;
  assert.deepEqual(tasks.map((t) => `${t.id} ${t.kind}`), ['T01-01 task', 'T01-01a action', 'T01-01b session', 'T01-02 task', 'T01-02a check', 'T01-02b check']);
  assert.equal(tasks[5].title, 'Before launch', 'a section without a task id is kept, after the last task');
  assert.match(plan.problems.join('\n'), /"## Before launch \(2026-11-03\)" names no task id - it became a check task after T01-02/);
  assert.equal(tasks[0].note, 'See `checks.md` T01-01; uses a | b.');
  assert.deepEqual(tasks[4].done_when, ['the form on a phone.', 'dark mode.']);
  assert.equal(tasks[4].date, '2026-11-02');
  assert.match(readFileSync(join(queue, '01-a.md'), 'utf8'), /State lives in `state\.yaml`/);
  assert.match(readFileSync(join(repo, '.volante-kit', 'addendum.md'), 'utf8'), /rows in `state\.yaml`/);
  assert.equal(loadProject(join(repo, '.volante-kit', 'config.json')).config.verify.mode, 'spec');
});

test('a queue with a broken row, or with both files, is left for the user', () => {
  const broken = `${STATE_2}| T01-03 | 01-a.md | Too | many | none | todo | - | - | x |\n`;
  const repo = repoWith(
    { format: 2, queue: { root: 'q', example: 'a' }, commit: { example: 'x' } },
    { 'q/bad/state.md': broken, 'q/both/state.md': STATE_2, 'q/both/state.yaml': 'format: 3\ntasks: []\n', 'q/good/state.md': STATE_2.split('\n').slice(0, 5).join('\n') },
  );
  const plan = planRepo(repo);
  const problems = plan.problems.join('\n');
  assert.match(problems, /q\/bad\/state\.md:9 T01-03: 9 cells instead of 8/);
  assert.match(problems, /q\/both: both state\.md and state\.yaml exist/);
  assert.ok(plan.ops.some((op) => op.dest === 'q/good/state.yaml'), 'other queues still migrate');
  assert.ok(plan.ops.every((op) => !op.src.startsWith('q/bad') && !op.src.startsWith('q/both')));
});

test('an invalid config blocks the whole migration', () => {
  const repo = repoWith({ format: 2, queue: { root: 'q', example: 'a' }, commit: { example: 'x' }, own_key: true }, { 'q/demo/state.md': STATE_2 });
  const plan = planRepo(repo);
  assert.match(plan.blocking.join(), /own_key: unknown key/);
  assert.ok(plan.ops.every((op) => op.src.startsWith('.volante-kit/')), 'queues are not planned');
});
