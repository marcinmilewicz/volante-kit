import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dumpYaml, lintQueue, nextTask, parseYaml, pendingVerification, readQueue, reviewScope, setFields, showTask, specContext, taskSection, uncommittedChange } from '../core/skills/spec-prep/queue.mjs';

const TOOL = new URL('../core/skills/spec-prep/queue.mjs', import.meta.url).pathname;
const SPEC = '# 01\n\n## 5. Tasks\n\n### T01-01 First\n\n### T01-02 Second\n';

function queue(yaml, specs = { '01-a.md': SPEC }, name = 'demo', root = mkdtempSync(join(tmpdir(), 'vk-q-'))) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.yaml'), yaml);
  for (const [file, text] of Object.entries(specs)) writeFileSync(join(dir, file), text);
  return { dir, root };
}

const VALID = `# Task state - demo
format: 3
tasks:
  - id: T01-01
    title: First
    spec: 01-a.md
    depends_on: []
    status: done
    date: 2026-11-01
    commit: abc1234
    note: "\`src/a.ts\` holds it"
  - id: T01-02
    title: Second
    spec: 01-a.md
    depends_on: [T01-01]
    status: todo
  - id: T01-02a
    title: Pick a color
    kind: decision
    status: waiting
    note: "Options: red / blue. Recommendation: red."
  - id: T01-02b
    title: Fix the import found in T01-02
    spec: 01-a.md
    depends_on: [T01-02a]
    status: todo
    scope: Change the import in \`src/b.ts\`.
    done_when:
      - the import points to src/c.ts
  - id: T01-02c
    title: The form on a phone
    kind: check
    status: waiting
    done_when:
      - "On an iPhone: the form fits the screen."
`;

test('YAML subset: what it reads is plain YAML, and it writes what it reads', () => {
  const doc = parseYaml(VALID);
  assert.equal(doc.format, '3');
  assert.equal(doc.tasks[0].note, '`src/a.ts` holds it');
  assert.deepEqual(doc.tasks[1].depends_on, ['T01-01']);
  const text = dumpYaml(doc, '# Task state - demo\n');
  assert.deepEqual(parseYaml(text), doc, 'round trip');
  assert.equal(dumpYaml(parseYaml(text), '# Task state - demo\n'), text, 'the canonical layout is stable');
  assert.match(text, /^format: 3$/m);
  assert.match(text, /^ {4}done_when:\n {6}- "On an iPhone: the form fits the screen\."$/m);

  const tricky = { format: '3', tasks: [{ id: 'T01-01', title: 'yes', note: '12e3', scope: 'line\n  indented\n# not a comment', commit: '1234567', read: ['a, b', '`x`'] }] };
  const again = parseYaml(dumpYaml(tricky));
  assert.deepEqual(again, tricky, 'values YAML would type or split are quoted');
  assert.match(dumpYaml(tricky), /title: "yes"/);
  assert.match(dumpYaml(tricky), /scope: \|-\n {6}line\n {8}indented\n {6}# not a comment/);
});

test('YAML subset: block lists at the key indentation, comments and | blocks', () => {
  const doc = parseYaml('a:\n- x # comment\n- "y"\nb: |\n  one\n\n  two\nc: ~\nd:\n');
  assert.deepEqual(doc, { a: ['x', 'y'], b: 'one\n\ntwo\n', c: null, d: null });
});

test('YAML subset: anything another parser could read differently is an error with a line number', () => {
  const cases = [
    ['a: `x`', /line 1: .*cannot start with `/],
    ['a: b: c', /line 1: ": " inside a plain value/],
    ['a: &x 1', /anchors, aliases and tags/],
    ['a: {b: 1}', /flow mappings/],
    ['a: >\n  x', /folded values/],
    ['a: x\n  y', /line 2: unexpected indentation/],
    ['a:\n\t- x', /line 2: a tab in the indentation/],
    ['a: "x', /unclosed "/],
    ['a: [x', /must end with \]/],
    ['a: 1\na: 2', /line 2: key "a" repeated/],
    ['---\na: 1', /document markers/],
    ['a: "x" y', /text after the closing quote/],
  ];
  for (const [text, message] of cases) assert.throws(() => parseYaml(text), message, text);
});

test('a valid queue passes, and next skips user tasks and unmet dependencies', () => {
  const { dir } = queue(VALID);
  const result = lintQueue(dir);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.rows, 5);
  assert.equal(nextTask(readQueue(dir)).id, 'T01-02');
  assert.equal(nextTask(readQueue(dir), { kind: 'fix' }), null);
  const cli = spawnSync(process.execPath, [TOOL, 'next', dir], { encoding: 'utf8' });
  assert.equal(cli.stdout, 'T01-02 task 01-a.md\n');
});

test('errors that would stop the loop or hand out the wrong task', () => {
  const { dir } = queue(`format: 3
tasks:
  - id: T01-01
    title: First
    spec: 01-a.md
    depends_on: []
    status: finished
  - id: T01-01
    title: Duplicate
    spec: 01-a.md
    status: todo
  - id: T01-03
    title: No section
    spec: 01-a.md
    depends_on: [decision]
    status: todo
  - id: T01-04
    title: Agent task waiting
    spec: 01-a.md
    status: waiting
  - id: T01-05
    title: Decision with todo
    kind: decision
    status: todo
  - id: T01-06
    title: A fix without gates
    kind: fix
    status: todo
    scope: x
    done_when: [y]
  - id: T01-07
    title: Inline without done_when
    status: todo
    scope: something
    owner: me
  - id: T01-08
    title: Not a list
    spec: 01-a.md
    depends_on: T01-01
    status: done
`);
  const errors = lintQueue(dir).errors.join('\n');
  assert.match(errors, /status "finished"/);
  assert.match(errors, /duplicate id/);
  assert.match(errors, /dependency "decision" does not exist/);
  assert.match(errors, /T01-03: todo task without a definition - a ### T01-03 section in 01-a\.md/);
  assert.match(errors, /T01-04: waiting is for user tasks/);
  assert.match(errors, /T01-05: a decision task is waiting or done/);
  assert.match(errors, /T01-06: a fix task names its gates/);
  assert.match(errors, /T01-07: unknown key owner/);
  assert.match(errors, /T01-07: an inline task needs both scope and done_when/);
  assert.match(errors, /T01-08: depends_on is a list - write \[T01-01\]/);
  assert.match(errors, /section ### T01-02 has no task/);
});

test('a parse error is reported with its line, a dependency cycle is an error', () => {
  const broken = queue('format: 3\ntasks:\n  - id: T01-01\n    note: `x`\n');
  assert.match(lintQueue(broken.dir).errors.join(), /state\.yaml: line 4: a plain value cannot start with `/);
  const cycle = queue(`format: 3
tasks:
  - id: T01-01
    title: A
    spec: 01-a.md
    depends_on: [T01-02]
    status: todo
  - id: T01-02
    title: B
    spec: 01-a.md
    depends_on: [T01-01]
    status: todo
`);
  assert.match(lintQueue(cycle.dir).errors.join(), /dependency cycle T01-01 -> T01-02 -> T01-01/);
});

test('a task is defined once: in the spec or inline, never both', () => {
  const { dir } = queue(`format: 3
tasks:
  - id: T01-01
    title: Both
    spec: 01-a.md
    status: todo
    scope: x
    done_when: [y]
  - id: T01-02
    title: Spec only
    spec: 01-a.md
    status: blocked
`);
  assert.match(lintQueue(dir).errors.join(), /T01-01: defined twice/);
  const missing = queue('format: 3\ntasks:\n  - id: T02-01\n    title: Open\n    spec: 02-x.md\n    status: todo\n', {});
  assert.match(lintQueue(missing.dir).errors.join(), /spec 02-x\.md does not exist, but T02-01 still need it/);
  const closed = queue('format: 3\ntasks:\n  - id: T02-01\n    title: Closed\n    spec: 02-x.md\n    status: done\n', {});
  assert.deepEqual(lintQueue(closed.dir).errors, []);
});

test('dependencies between queues only with --cross-deps', () => {
  const root = mkdtempSync(join(tmpdir(), 'vk-cross-'));
  queue('format: 3\ntasks:\n  - id: T01-01\n    title: A\n    spec: 01-a.md\n    status: done\n', { '01-a.md': '### T01-01 A\n' }, 'e1', root);
  const { dir } = queue('format: 3\ntasks:\n  - id: T01-01\n    title: B\n    spec: 01-b.md\n    depends_on: [e1/T01-01, e1/T09-09]\n    status: todo\n', { '01-b.md': '### T01-01 B\n' }, 'e2', root);
  assert.match(lintQueue(dir).errors.join(), /cross_deps is off/);
  assert.deepEqual(lintQueue(dir, { crossDeps: true }).errors, ['state.yaml:3 T01-01: dependency e1/T09-09 does not exist']);
});

test('an older queue points to migrate; a leftover checks.md is a warning', () => {
  const root = mkdtempSync(join(tmpdir(), 'vk-old-'));
  mkdirSync(join(root, 'old'));
  writeFileSync(join(root, 'old', 'state.md'), '| Id | Spec | Task |\n');
  assert.match(lintQueue(join(root, 'old')).errors.join(), /an older queue format - run `volante-kit migrate/);
  const { dir } = queue(VALID);
  writeFileSync(join(dir, 'checks.md'), '# To check\n');
  assert.match(lintQueue(dir).warnings.join(), /checks\.md is not part of format 3/);
});

function gitRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'vk-git-'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  const commit = (file, message) => {
    writeFileSync(join(repo, file), `${message}\n`);
    git('add', file);
    git('commit', '-q', '-m', message);
    return git('rev-parse', '--short=9', 'HEAD');
  };
  return { repo, git, commit };
}

test('pending: done tasks committed after the last green gate run', () => {
  const { repo, commit } = gitRepo();
  const first = commit('a.txt', 'feat: a (T01-01)');
  const yaml = (verification, second) => `format: 3
${verification}tasks:
  - id: T01-01
    title: A
    spec: 01-a.md
    status: done
    commit: ${first}
  - id: T01-02
    title: B
    spec: 01-a.md
    status: ${second ? 'done' : 'todo'}${second ? `\n    commit: ${second}` : ''}
`;
  const { dir } = queue(yaml('', null), { '01-a.md': SPEC }, 'demo', repo);
  assert.deepEqual(pendingVerification(readQueue(dir)).tasks, ['T01-01'], 'never verified');
  writeFileSync(join(dir, 'state.yaml'), yaml(`verification:\n  status: green\n  commit: ${first}\n`, null));
  assert.equal(pendingVerification(readQueue(dir)).pending, false);
  const second = commit('b.txt', 'feat: b (T01-02)');
  writeFileSync(join(dir, 'state.yaml'), yaml(`verification:\n  status: green\n  commit: ${first}\n`, second));
  assert.deepEqual(pendingVerification(readQueue(dir)), { pending: true, tasks: ['T01-02'], reason: `green at ${first}` });
  writeFileSync(join(dir, 'state.yaml'), yaml(`verification:\n  status: red\n  commit: ${second}\n  failed: [test]\n`, second));
  assert.equal(pendingVerification(readQueue(dir)).pending, true, 'red is pending');
});

test('set changes fields, keeps the header and writes the canonical layout', () => {
  const { dir } = queue(VALID);
  setFields(readQueue(dir), 'T01-02', ['status=done', 'date=2026-11-28', 'commit=abc123456', 'note=Uses `x`: see b.ts']);
  const text = readFileSync(join(dir, 'state.yaml'), 'utf8');
  assert.match(text, /^# Task state - demo\nformat: 3\n/);
  const task = readQueue(dir).tasks.find((t) => t.id === 'T01-02');
  assert.equal(task.status, 'done');
  assert.equal(task.note, 'Uses `x`: see b.ts');
  assert.deepEqual(lintQueue(dir).errors, []);
  assert.throws(() => setFields(readQueue(dir), 'T01-02', ['scope=x']), /cannot set "scope"/);
});

test('YAML subset: values that once broke the round trip, and input other parsers read differently', () => {
  const values = ['a\u2028b', 'line\rbreak', '\n  indented after a blank line', '\n', 'x\n', 'trailing  ', '', ' lead', 'tab\tin', 'q"uote\\', 'emoji 😀'];
  for (const value of values) {
    const text = dumpYaml({ format: '3', tasks: [{ id: 'T01-01', note: value }] });
    assert.equal(parseYaml(text).tasks[0].note, value, JSON.stringify(value));
  }
  assert.equal(parseYaml('a: |+\n  x\n').a, 'x\n', '|+ at the end of the file');
  assert.equal(parseYaml('a: |+\n\n\nb: 1\n').a, '\n\n');
  assert.throws(() => parseYaml('a: |\n  x\n     \n  y\n'), /line 3: a line of only spaces/);
  assert.throws(() => parseYaml('__proto__:\n  status: done\n'), /__proto__ is reserved/);
  assert.throws(() => parseYaml('a: "\\U00110000"'), /not a Unicode character/);
  assert.deepEqual(parseYaml('a: 1\r\nb: 2\rc: 3'), { a: '1', b: '2', c: '3' }, 'CR and CRLF line breaks');
});

test('pending: a last gate run that is not in the history of HEAD (rebase, amend) verifies nothing', () => {
  const { repo, git, commit } = gitRepo();
  const first = commit('a.txt', 'feat: a (T01-01)');
  git('checkout', '-q', '-b', 'side');
  const elsewhere = commit('b.txt', 'other work');
  git('checkout', '-q', '-');
  const yaml = `format: 3\nverification:\n  status: green\n  commit: ${elsewhere}\ntasks:\n  - id: T01-01\n    title: A\n    spec: 01-a.md\n    status: done\n    commit: ${first}\n`;
  const { dir } = queue(yaml, { '01-a.md': SPEC }, 'demo', repo);
  const result = pendingVerification(readQueue(dir));
  assert.equal(result.pending, true);
  assert.match(result.reason, /not in the history of HEAD/);
});

test('show: one call gives the entry, its definition, the notes of its dependencies and sections 1-4 of the spec', () => {
  const spec = '# 01. Demo\n\n## 1. Goal\n\nThe goal.\n\n## 2. Map\n\n`src/a.ts` - the form\n\n## 5. Tasks\n\n### T01-01 First\n\nScope: one.\n\n### T01-02 Second\n\nScope: two.\n\nDone when:\n\n- it works\n\n## 6. Completion criteria\n\nAll done.\n';
  const { dir } = queue(VALID, { '01-a.md': spec });
  const q = readQueue(dir);
  const planned = showTask(q, 'T01-02');
  assert.match(planned, /^# T01-02 Second$/m);
  assert.match(planned, /^status: todo$/m);
  assert.match(planned, /- T01-01 \(done\) First\n  note: `src\/a.ts` holds it/);
  assert.match(planned, /### T01-02 Second\n\nScope: two\.\n\nDone when:\n\n- it works/);
  assert.doesNotMatch(planned, /Scope: one|Completion criteria/, 'other tasks and section 6 stay out');
  assert.match(planned, /## 2\. Map\n\n`src\/a.ts` - the form/);
  assert.match(showTask(q, 'T01-01'), /^commit: abc1234$/m);
  const inline = showTask(q, 'T01-02b');
  assert.match(inline, /Scope:\nChange the import in `src\/b.ts`\./);
  assert.match(inline, /Done when:\n- the import points to src\/c.ts/);
  assert.match(inline, /- T01-02a \(waiting\) Pick a color\n  note: Options: red \/ blue/);
  assert.throws(() => showTask(q, 'T09-09'), /no task T09-09/);
  const cli = spawnSync(process.execPath, [TOOL, 'show', dir, 'T01-02'], { encoding: 'utf8' });
  assert.equal(cli.status, 0);
  assert.equal(cli.stdout, planned);
});

test('show: spec sections by number, whatever language the headings are in', () => {
  assert.equal(specContext('# 01\n\n## 1. Cel\n\nx\n\n## 5. Zadania\n\n### T01-01 A\n'), '# 01\n\n## 1. Cel\n\nx');
  assert.equal(specContext('# 01\n\nintro\n\n### T01-01 A\n'), '# 01\n\nintro', 'no section 5: up to the first task');
  assert.equal(taskSection('### T01-01 A\nbody\n### T01-01a B\nother\n', 'T01-01'), '### T01-01 A\nbody');
  assert.equal(taskSection('### T01-01a B\n', 'T01-01'), null, 'a derived id is not its parent');
});

test('changes: an uncommitted state.yaml that only records commit hashes is told apart from other changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'vk-q-git-'));
  const { dir } = queue(VALID.replace('    commit: abc1234\n', ''), { '01-a.md': SPEC }, 'demo', root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'queue');
  assert.equal(uncommittedChange(readQueue(dir)), 'none');
  setFields(readQueue(dir), 'T01-01', ['commit=abc1234']);
  assert.equal(uncommittedChange(readQueue(dir)), 'hashes');
  assert.equal(spawnSync(process.execPath, [TOOL, 'changes', dir], { encoding: 'utf8' }).stdout, 'hashes\n');
  setFields(readQueue(dir), 'T01-02', ['status=done']);
  assert.equal(uncommittedChange(readQueue(dir)), 'other');
  const { dir: outside } = queue(VALID);
  assert.equal(uncommittedChange(readQueue(outside)), 'untracked');
});

test('files: the review scope is the task commits, also on the base branch, without other commits and queue files', () => {
  const { dir, root } = queue(VALID);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  let second = 0;
  const commit = (files, message) => {
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
    git('add', '-A');
    const date = `2026-11-01T10:00:${String((second += 1)).padStart(2, '0')}Z`;
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit({ 'README.md': 'x\n' }, 'start');
  const first = commit({ 'a.ts': '1\n', 'demo/note.md': 'queue file\n' }, 'T01-01');
  commit({ 'other.ts': 'someone else\n' }, 'not a task');
  const last = commit({ 'a.ts': '1\n2\n', 'zażółć.ts': '1\n2\n3\n4\n' }, 'T01-02');
  setFields(readQueue(dir), 'T01-01', [`commit=${first.slice(0, 9)}`]);
  setFields(readQueue(dir), 'T01-02', ['status=done', `commit=${last.slice(0, 9)}`]);

  const scope = reviewScope([readQueue(dir)]);
  assert.deepEqual(scope.files.map((f) => [f.path, f.added, f.removed]), [['zażółć.ts', 4, 0], ['a.ts', 2, 0]]);
  assert.deepEqual(scope.files[1].tasks, [`demo/T01-01 ${first.slice(0, 9)}`, `demo/T01-02 ${last.slice(0, 9)}`], 'the newest task last');
  assert.deepEqual(scope.specs, ['demo/01-a.md']);
  assert.deepEqual(reviewScope([readQueue(dir)], { since: first }).files.map((f) => f.tasks.length), [1, 1], 'only the commits after it');

  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
  assert.match(run('files', dir, '--since', first).stdout, /^2 files, 1 task commits\nspec demo\/01-a\.md\n/);
  assert.equal(run('files', dir, '--since', last).stdout, '0 files, 0 task commits\n');
  assert.equal(run('files', dir, '--since').status, 2);
  assert.equal(run('next', dir, '--since', first).status, 2, 'only for files');

  setFields(readQueue(dir), 'T01-01', ['commit=abc1234']);
  assert.deepEqual(reviewScope([readQueue(dir)]).missing, ['demo/T01-01 abc1234']);
});
