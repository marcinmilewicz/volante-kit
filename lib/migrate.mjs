// Queue format migrations, chained: 1 -> 2 -> 3.
//
// Format 1 (kit 0.1-0.2): Polish keywords - stan.md, otwarte.md, zrobione, czeka, Zalezy od, zasady.md.
// Format 2 (kit 0.3):     the same Markdown table and checks.md, with English keywords.
// Format 3 (kit 0.4):     state.yaml - one entry per task with a kind; the items of checks.md become `check` tasks,
//                         the Decision:/User:/Session: prefixes become kinds, verify commands become named gates.
//
// Only structure and keywords change: titles, notes and prose stay in the language they were written in
// (language.content of the config says which language agents keep writing in).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ADDENDUM_FILE, applyDefaults, parseAddendum, validateConfig } from './config.mjs';
import { renderCore } from './generate.mjs';
import { TABLE_COLUMNS, parseStateTable } from './legacy.mjs';
import { STATE_FILE, derivedId, dumpYaml } from '../core/skills/spec-prep/queue.mjs';

const STATE_1 = 'stan.md';
const CHECKS_1 = 'otwarte.md';
const ADDENDUM_1 = 'zasady.md';
const STATE_2 = 'state.md';
const CHECKS_2 = 'checks.md';

// ---------------------------------------------------------------------------------------------------------------
// Format 1 -> 2 (text rewrites of the Markdown files)

const STATUS_1 = { todo: 'todo', zrobione: 'done', zablokowane: 'blocked', czeka: 'waiting', 'do commita': 'uncommitted' };
const TASK_PREFIX_1 = [
  [/^Decyzja:/, 'Decision:'],
  [/^Sesja:/, 'Session:'],
];
const FILE_NAMES_1 = [
  [/\bstan\.md\b/g, STATE_2],
  [/\botwarte\.md\b/g, CHECKS_2],
  [/\bzasady\.md\b/g, ADDENDUM_FILE],
];
// Line-anchored rewrites in spec files; the first matching rule wins. Both spellings (with and without Polish
// diacritics) are accepted.
const SPEC_LINES_1 = [
  [/^##\s*1\.\s*Cel\s*$/, '## 1. Goal'],
  [/^##\s*2\.\s*Mapa\s*$/, '## 2. Map'],
  [/^##\s*3\.\s*Zasady wsp[oó]lne\s*$/, '## 3. Shared rules'],
  [/^##\s*4\.\s*Decyzje zapisane\s*$/, '## 4. Recorded decisions'],
  [/^##\s*5\.\s*Zadania\s*$/, '## 5. Tasks'],
  [/^##\s*6\.\s*Kryteria uko[nń]czenia speca\s*$/, '## 6. Completion criteria'],
  [/^Zale[zż]y od:(\s*)brak\s*$/, 'Depends on:$1none'],
  [/^Zale[zż]y od:/, 'Depends on:'],
  [/^Czytaj:/, 'Read:'],
  [/^Zakres:/, 'Scope:'],
  [/^Gotowe, gdy:/, 'Done when:'],
  [/^Data:/, 'Date:'],
  [/^[ZŹ]r[oó]d[lł]o:/, 'Source:'],
];
const CHECK_ITEM_1 = /^(\s*- \[[ xX]\] )Do sprawdzenia:/;
const ADDENDUM_HEADINGS_1 = {
  'Twarde zakazy': 'Hard rules',
  Weryfikacja: 'Verification',
  Odbior: 'Acceptance',
  Odbiór: 'Acceptance',
  Przeglad: 'Review',
  Przegląd: 'Review',
};

const rename = (rules) => (text) => rules.reduce((out, [pattern, name]) => out.replace(pattern, name), text);
const renameFiles1 = rename(FILE_NAMES_1);
const renameFiles2 = rename([[/\bstate\.md\b/g, STATE_FILE]]);

/** Rewrites lines outside ``` fences; returns the text and the number of changed lines. */
function rewriteLines(text, rewrite) {
  let fenced = false;
  let changed = 0;
  const lines = text.split('\n').map((line) => {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
      return line;
    }
    if (fenced) return line;
    const next = rewrite(line);
    if (next !== line) changed += 1;
    return next;
  });
  return { text: lines.join('\n'), changed };
}

function config1to2(raw) {
  const language = { content: raw.language?.diacritics ? 'Polish' : 'Polish without diacritics' };
  const next = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'language') continue;
    next[key] = key === 'format' ? 2 : structuredClone(value);
    if (key === (Object.hasOwn(raw, 'rules_file') ? 'rules_file' : 'format')) next.language = language;
  }
  if (next.queue?.unit === 'katalog') next.queue.unit = 'queue';
  return next;
}

export function migrateAddendumText(text) {
  const headings = text.replace(/^## (.+?)[ \t]*$/gm, (line, name) => (ADDENDUM_HEADINGS_1[name] ? `## ${ADDENDUM_HEADINGS_1[name]}` : line));
  return renameFiles2(renameFiles1(headings));
}

/** Format 1 spec -> format 2 keywords. */
export function migrateSpecText(text) {
  return rewriteLines(text, (line) => {
    const rule = SPEC_LINES_1.find(([pattern]) => pattern.test(line));
    return renameFiles1(rule ? line.replace(rule[0], rule[1]) : line);
  });
}

/** Format 1 stan.md -> a format 2 table (keywords only). */
export function migrateStateText(text) {
  const { headerIndex, rows } = parseStateTable(text);
  if (headerIndex === -1) return { text, rows: 0, problems: [`${STATE_1}: no | Id | table`] };
  const lines = text.split('\n');
  lines[headerIndex] = `| ${TABLE_COLUMNS.join(' | ')} |`;
  const problems = [];
  for (const row of rows) {
    const cells = [...row.cells];
    if (cells.length !== TABLE_COLUMNS.length) continue; // reported by the format 2 -> 3 step
    const status = STATUS_1[cells[4]];
    if (status) cells[4] = status;
    else problems.push(`${STATE_1}:${row.line} ${row.id}: unknown status "${cells[4]}" left as is`);
    if (cells[3] === 'brak') cells[3] = 'none';
    for (const [pattern, prefix] of TASK_PREFIX_1) cells[2] = cells[2].replace(pattern, prefix);
    lines[row.line - 1] = `| ${cells.join(' | ')} |`;
  }
  return { text: renameFiles1(lines.join('\n')), rows: rows.length, problems };
}

/** Format 1 otwarte.md -> format 2 checks.md sections. */
export function migrateChecksText(text) {
  return rewriteLines(text, (line) => renameFiles1(line.replace(CHECK_ITEM_1, '$1Check:'))).text;
}

// ---------------------------------------------------------------------------------------------------------------
// Format 2 -> 3 (state.yaml)

const NO_VALUE = new Set(['', '-', 'none']);
const PREFIX_KINDS = [
  ['Decision:', 'decision'],
  ['User:', 'action'],
  ['Session:', 'session'],
];
const USER_STATUSES = new Set(['waiting', 'done']);

/** A gate name for a format 2 command: what it checks, else the script name. */
export function gateName(command) {
  const c = command.toLowerCase();
  if (/typecheck|type-check|\btsc\b|mypy|pyright|cargo check|deno check/.test(c)) return 'typecheck';
  if (/lint|eslint|ruff|clippy|biome|golangci|go vet/.test(c)) return 'lint';
  if (/\btest|vitest|jest|pytest|mocha/.test(c)) return 'test';
  if (/format|prettier|\bfmt\b/.test(c)) return 'format';
  if (/\bbuild\b/.test(c)) return 'build';
  const last = c.trim().split(/\s+/).at(-1).split('/').at(-1).replace(/\.[a-z0-9]+$/, '').split(':').at(-1);
  return last.replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 40) || 'check';
}

function namedGates(commands, taken) {
  return commands.map((run) => {
    const base = gateName(run);
    let name = base;
    for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
    taken.add(name);
    return { name, run };
  });
}

/** verify of format 2 (mode batch|task, task/batch/final command lists) -> format 3 (mode, named gates). */
export function migrateVerify(verify = {}) {
  const mode = verify.mode === 'task' ? 'task' : 'spec';
  const commands = [...new Set(mode === 'task' ? (verify.task ?? []) : [...(verify.task ?? []), ...(verify.batch ?? [])])];
  const taken = new Set();
  const gates = namedGates(commands, taken);
  const final = namedGates([...new Set(verify.final ?? [])].filter((run) => !commands.includes(run)), taken);
  return { mode, gates, ...(final.length ? { final } : {}) };
}

function config2to3(raw) {
  const next = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'format') next.format = 3;
    else if (key === 'verify') next.verify = migrateVerify(value);
    else next[key] = structuredClone(value);
  }
  if (!next.verify) next.verify = migrateVerify({});
  return next;
}

/** A config of an older format in format 3, or null when it already is. */
export function migrateConfig(raw) {
  if (raw?.format === 1) return config2to3(config1to2(raw));
  if (raw?.format === 2) return config2to3(raw);
  return null;
}

const unescapeCell = (cell) => (cell ?? '').replace(/\\\|/g, '|');

/** The rows of a format 2 table as format 3 task entries. Rows with the wrong number of cells stop the queue. */
export function tableToTasks(text, where = STATE_2) {
  const { headerIndex, rows } = parseStateTable(text);
  const problems = [];
  if (headerIndex === -1) return { tasks: null, problems: [`${where}: no | Id | table`], blocking: true };
  const broken = rows.filter((row) => row.cells.length !== TABLE_COLUMNS.length);
  if (broken.length) {
    const lines = broken.map((row) => `${where}:${row.line} ${row.id}: ${row.cells.length} cells instead of ${TABLE_COLUMNS.length}`);
    return { tasks: null, problems: [...lines, `${where}: fix these rows by hand, then migrate again - the queue was left as is`], blocking: true };
  }
  const tasks = rows.map((row) => {
    const [id, spec, title, deps, status, date, commit, note] = row.cells.map(unescapeCell);
    const entry = { id, title: renameFiles2(title) };
    for (const [prefix, kind] of PREFIX_KINDS) {
      if (title.startsWith(prefix)) {
        entry.kind = kind;
        entry.title = renameFiles2(title.slice(prefix.length).trim()) || title;
      }
    }
    if (status === 'waiting' && !entry.kind) {
      entry.kind = 'action';
      problems.push(`${where}:${row.line} ${id}: a waiting row without Decision:/User:/Session: - kind action`);
    }
    if (!NO_VALUE.has(spec)) entry.spec = spec;
    entry.depends_on = NO_VALUE.has(deps) ? [] : deps.split(',').map((d) => d.trim()).filter(Boolean);
    entry.status = status;
    if (entry.kind && !USER_STATUSES.has(status)) {
      entry.status = 'waiting';
      problems.push(`${where}:${row.line} ${id}: a ${entry.kind} row with status ${status} - set to waiting`);
    }
    if (!NO_VALUE.has(date)) entry.date = date;
    if (!NO_VALUE.has(commit)) entry.commit = commit;
    if (!NO_VALUE.has(note)) entry.note = renameFiles2(note);
    return entry;
  });
  return { tasks, problems, blocking: false };
}

/** Adds the open items of a format 2 checks.md as `check` tasks, each right after the task that wrote it. */
export function checksToTasks(text, tasks, where = CHECKS_2) {
  const problems = [];
  const lastRow = tasks.at(-1)?.id;
  for (const section of text.split(/^## /m).slice(1)) {
    const [heading, ...body] = section.split('\n');
    const head = heading.match(/^(T\d+-[A-Za-z0-9]+)\s*[-–—]?\s*(.*?)\s*(?:\((\d{4}-\d{2}-\d{2})\))?\s*$/);
    const items = [];
    const other = [];
    for (const line of body) {
      const item = line.match(/^\s*- \[( |x|X)\]\s*(?:Check:\s*)?(.*\S)\s*$/);
      if (item) {
        if (item[1] === ' ') items.push(item[2]);
      } else if (line.trim()) other.push(line.trim());
    }
    if (!items.length) continue; // every item checked: nothing is open
    // A section without a task id belongs to no task; it is kept as a check after the last task of the queue.
    const loose = head ? null : heading.trim().match(/^(.*?)\s*(?:\((\d{4}-\d{2}-\d{2})\))?\s*$/);
    const parent = head ? head[1] : lastRow;
    if (!parent) {
      problems.push(`${where}: section "## ${heading.trim()}" - the queue has no task to attach it to; it is only in the backup`);
      continue;
    }
    if (!head) problems.push(`${where}: section "## ${heading.trim()}" names no task id - it became a check task after ${parent}`);
    const date = head ? head[3] : loose[2];
    const entry = {
      id: derivedId(tasks.map((t) => t.id), parent),
      title: (head ? head[2] : loose[1]) || `Check after ${parent}`,
      kind: 'check',
      depends_on: [],
      status: 'waiting',
      ...(date ? { date } : {}),
      done_when: items,
      ...(other.length ? { note: other.join(' ') } : {}),
    };
    const at = tasks.findIndex((t) => t.id === parent);
    let index = at === -1 ? tasks.length : at + 1;
    while (index < tasks.length && tasks[index].id.startsWith(parent)) index += 1;
    tasks.splice(index, 0, entry);
  }
  return problems;
}

function stateHeader(config, name) {
  const template = renderCore('skills/spec-prep/templates/state.yaml.tmpl', config, parseAddendum('').sections);
  return template.slice(0, template.search(/^format:/m)).replaceAll('<queue>', name);
}

/** state.md (+ checks.md) of format 2 -> the text of state.yaml. */
export function queueToYaml({ state, checks, name, config }) {
  const table = tableToTasks(state);
  if (table.blocking) return { text: null, rows: 0, problems: table.problems };
  const problems = [...table.problems];
  if (checks) problems.push(...checksToTasks(checks, table.tasks));
  return { text: dumpYaml({ format: 3, tasks: table.tasks }, stateHeader(config, name)), rows: table.tasks.length, problems };
}

// ---------------------------------------------------------------------------------------------------------------
// Plans

/**
 * Planned changes for one queue directory of format 1 or 2: [{ src, dest, content, what }], paths relative to
 * `base`; `dest: null` removes `src` (after the backup).
 */
export function planQueue(base, rel, name, config) {
  const dir = join(base, rel);
  const has = (file) => existsSync(join(dir, file));
  const read = (file) => readFileSync(join(dir, file), 'utf8');
  if (has(STATE_FILE)) {
    const old = [STATE_1, STATE_2].find(has);
    return { ops: [], problems: [`${rel}: both ${old} and ${STATE_FILE} exist - skipped, merge them by hand`] };
  }
  const v1 = has(STATE_1);
  const stateFile = v1 ? STATE_1 : STATE_2;
  const checksFile = v1 ? CHECKS_1 : CHECKS_2;
  const problems = [];
  let state = read(stateFile);
  if (v1) {
    const step = migrateStateText(state);
    state = step.text;
    problems.push(...step.problems.map((p) => `${rel}/${p}`));
  }
  const checks = has(checksFile) ? (v1 ? migrateChecksText(read(checksFile)) : read(checksFile)) : '';
  const result = queueToYaml({ state, checks, name, config });
  problems.push(...result.problems.map((p) => `${rel}/${p}`));
  if (!result.text) return { ops: [], problems };
  const ops = [{ src: `${rel}/${stateFile}`, dest: `${rel}/${STATE_FILE}`, content: result.text, what: `${result.rows} rows -> tasks` }];
  if (has(checksFile)) ops.push({ src: `${rel}/${checksFile}`, dest: null, what: 'open items -> check tasks in state.yaml' });
  const listed = parseStateTable(state).rows.map((row) => row.spec);
  const specs = new Set([...readdirSync(dir).filter((file) => /^\d+-.*\.md$/.test(file)), ...listed]);
  for (const spec of [...specs].filter((file) => file && /\.md$/.test(file) && !file.includes('/') && has(file)).sort()) {
    const original = read(spec);
    const step1 = v1 ? migrateSpecText(original).text : original;
    const text = rewriteLines(step1, renameFiles2).text;
    if (text !== original) {
      const changed = text.split('\n').filter((line, i) => line !== original.split('\n')[i]).length;
      ops.push({ src: `${rel}/${spec}`, dest: `${rel}/${spec}`, content: text, what: `${changed} lines` });
    }
  }
  return { ops, problems };
}

/** Planned changes for a config file and the addendum next to it, paths relative to `base`. */
export function planConfig(base, configRel) {
  const ops = [];
  const problems = [];
  const notes = [];
  const rel = dirname(configRel);
  const raw = JSON.parse(readFileSync(join(base, configRel), 'utf8'));
  const migrated = migrateConfig(raw);
  const config = migrated ?? raw;
  if (migrated) {
    const gates = migrated.verify.gates.map((g) => g.name).join(', ') || 'none';
    const language = raw.format === 1 ? `, language.content "${migrated.language.content}"` : '';
    ops.push({
      src: configRel,
      dest: configRel,
      content: `${JSON.stringify(migrated, null, 2)}\n`,
      what: `format ${raw.format} -> 3${language}, verify.mode ${migrated.verify.mode}, gates ${gates}`,
    });
    if (migrated.verify.mode !== 'run') {
      notes.push(`${configRel}: verify.mode stays "${migrated.verify.mode}" (the behavior you had); set "run" to run the gates once per spec-batch run`);
    }
  }
  const oldAddendum = join(rel, ADDENDUM_1);
  const newAddendum = join(rel, ADDENDUM_FILE);
  let addendum = null;
  if (existsSync(join(base, oldAddendum))) {
    if (existsSync(join(base, newAddendum))) {
      problems.push(`${oldAddendum}: ${ADDENDUM_FILE} already exists - merge them by hand`);
    } else {
      addendum = { src: oldAddendum, text: migrateAddendumText(readFileSync(join(base, oldAddendum), 'utf8')), what: 'section headings in English' };
    }
  } else if (existsSync(join(base, newAddendum)) && migrated) {
    const original = readFileSync(join(base, newAddendum), 'utf8');
    const text = renameFiles2(original);
    if (text !== original) addendum = { src: newAddendum, text, what: `${STATE_2} -> ${STATE_FILE}` };
  }
  if (addendum) {
    problems.push(...parseAddendum(addendum.text, newAddendum).errors);
    ops.push({ src: addendum.src, dest: newAddendum, content: addendum.text, what: addendum.what });
  }
  const addendumText = addendum?.text ?? (existsSync(join(base, newAddendum)) ? readFileSync(join(base, newAddendum), 'utf8') : '');
  if (/\b(checks|otwarte)\.md\b/.test(addendumText)) {
    problems.push(`${newAddendum}: mentions checks.md - rewrite it as "a check task" (format 3 has no checks.md)`);
  }
  // An invalid result would leave the repo half-migrated with a config nothing can load - the CLI refuses to write.
  const blocking = validateConfig(config).map((e) => `${configRel}: ${e}`);
  return { ops, problems, notes, blocking, config };
}

/** Whole repo: .volante-kit/ and every queue of format 1 or 2 under queue.root. */
export function planRepo(repo) {
  const plan = planConfig(repo, '.volante-kit/config.json');
  if (plan.blocking.length) return plan;
  const config = applyDefaults(plan.config);
  const root = join(repo, config.queue.root);
  const queues = existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && [STATE_1, STATE_2].some((f) => existsSync(join(root, e.name, f))))
    : [];
  for (const queue of queues.map((e) => e.name).sort()) {
    const result = planQueue(repo, `${config.queue.root}/${queue}`, queue, config);
    plan.ops.push(...result.ops);
    plan.problems.push(...result.problems);
  }
  return plan;
}

/**
 * Applies a plan. Every original is first copied to `backupDir` (same relative paths), then the new files are
 * written and renamed or removed originals deleted. `resolve` maps a relative path to a safe absolute one (or null).
 */
export function applyPlan(ops, { resolve, backupDir }) {
  const target = (path) => {
    const full = resolve(path);
    if (!full) throw new Error(`${path}: path outside the repo - refusing`);
    return full;
  };
  for (const op of ops) {
    const backup = target(join(backupDir, op.src));
    mkdirSync(dirname(backup), { recursive: true });
    copyFileSync(target(op.src), backup);
  }
  for (const op of ops) {
    if (op.dest) writeFileSync(target(op.dest), op.content);
    if (op.src !== op.dest) rmSync(target(op.src));
  }
}
