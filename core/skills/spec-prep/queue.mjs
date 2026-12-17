#!/usr/bin/env node
// volante-kit: the queue tool (docs/FORMAT.md, format 3). Copied 1:1 into the repo, no dependencies.
//
//   node queue.mjs lint    <queue dir> [...] [--cross-deps]  validate; exit 0 = no errors (warnings allowed), 1 = errors
//   node queue.mjs next    <queue dir> [--kind fix] [--cross-deps]  the task the loop takes next: "<id> <kind> <spec|->", or nothing
//   node queue.mjs status  <queue dir> [...] [--cross-deps]  one line per queue: ready, waiting for the user, verification
//   node queue.mjs pending <queue dir> [...]                 exit 0 when committed work waits for a gate run, 1 when not
//   node queue.mjs set     <queue dir> <id> key=value [...]  change fields of one task (status, date, commit, note, ...)
//   node queue.mjs show    <queue dir> <id>                 everything a run needs from the queue: the task, the notes of
//                                                           its dependencies, sections 1-4 of its spec
//   node queue.mjs changes <queue dir>                      the uncommitted change of state.yaml: none, hashes (only
//                                                           `commit` fields recorded), other, untracked
//   node queue.mjs files   <queue dir> [...] [--since <commit>]  what the task commits of the queues changed, for a code
//                                                           review: the specs, then every file with its tasks
//
// state.yaml is a strict subset of YAML: whatever this tool accepts, any YAML parser reads the same way, and what it
// cannot read the same way (anchors, flow mappings, folded or multi-line plain values) is an error with a line
// number instead of a silent misreading. Scalars are text; only null, true and false are typed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FORMAT = '3';
export const STATE_FILE = 'state.yaml';
export const STATUSES = ['todo', 'done', 'blocked', 'waiting', 'uncommitted'];
/** Kinds the agent does (the loop takes them) and kinds that wait for the user. */
export const AGENT_KINDS = ['task', 'fix'];
export const USER_KINDS = ['decision', 'action', 'session', 'check'];
export const KINDS = [...AGENT_KINDS, ...USER_KINDS];
export const TASK_KEYS = ['id', 'title', 'kind', 'spec', 'depends_on', 'status', 'date', 'commit', 'gates', 'read', 'scope', 'done_when', 'note'];
export const VERIFICATION_KEYS = ['status', 'commit', 'date', 'failed', 'since'];
const TOP_KEYS = ['format', 'verification', 'tasks'];
const LIST_KEYS = new Set(['depends_on', 'gates', 'read', 'done_when']);
const ID = /^T\d+-[A-Za-z0-9]+$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPEN_STATUSES = new Set(['todo', 'blocked', 'uncommitted']);
const MIGRATE_HINT = 'run `volante-kit migrate <repo>`';

// ---------------------------------------------------------------------------------------------------------------
// YAML subset

export class YamlError extends Error {
  constructor(line, message) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

const LINE_OF = new WeakMap();
/** Line number where a parsed mapping or list starts (for error messages). */
export const lineOf = (node) => (node && typeof node === 'object' ? (LINE_OF.get(node) ?? 0) : 0);

const KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?=[ \t]|$)(.*)$/;
const isItem = (content) => content === '-' || content.startsWith('- ');
const QUOTE_IT = 'put the value in double quotes';

function typed(plain) {
  if (/^(null|Null|NULL|~)?$/.test(plain)) return null;
  if (/^(true|True|TRUE)$/.test(plain)) return true;
  if (/^(false|False|FALSE)$/.test(plain)) return false;
  return plain;
}

/** A quoted scalar starting at text[start]; returns its value and the index after the closing quote. */
function readQuoted(text, start, line) {
  const q = text[start];
  let out = '';
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (q === "'") {
      if (ch !== "'") out += ch;
      else if (text[i + 1] === "'") {
        out += "'";
        i += 1;
      } else return { value: out, end: i + 1 };
      continue;
    }
    if (ch === '"') return { value: out, end: i + 1 };
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const e = text[i + 1];
    const simple = { '\\': '\\', '"': '"', '/': '/', n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', f: '\f', ' ': ' ' };
    if (e !== undefined && Object.hasOwn(simple, e)) {
      out += simple[e];
      i += 1;
      continue;
    }
    const size = { x: 2, u: 4, U: 8 }[e];
    const hex = size ? text.slice(i + 2, i + 2 + size) : '';
    if (!size || hex.length !== size || !/^[0-9a-fA-F]+$/.test(hex)) {
      throw new YamlError(line, `unknown escape \\${e ?? ''} in a double-quoted value`);
    }
    const code = parseInt(hex, 16);
    if (code > 0x10ffff) throw new YamlError(line, `escape \\${e}${hex} is not a Unicode character`);
    out += String.fromCodePoint(code);
    i += 1 + size;
  }
  throw new YamlError(line, `unclosed ${q} - a quoted value must end on the same line (use | for several lines)`);
}

function restIsComment(rest, line, after) {
  if (rest.trim() && !/^[ \t]+#/.test(rest)) throw new YamlError(line, `text after ${after}`);
}

function plainScalar(text, line) {
  const c = text[0];
  if (c === '{') throw new YamlError(line, 'flow mappings ({...}) are not supported - write the keys on separate lines');
  if ('&*!'.includes(c)) throw new YamlError(line, `anchors, aliases and tags (${c}) are not supported - ${QUOTE_IT}`);
  if (',]}@`%'.includes(c)) throw new YamlError(line, `a plain value cannot start with ${c} - ${QUOTE_IT}`);
  if (/^[-?:](\s|$)/.test(text)) throw new YamlError(line, `a plain value cannot start with "${c} " - ${QUOTE_IT}`);
  const comment = text.match(/[ \t]#/);
  const plain = (comment ? text.slice(0, comment.index) : text).trim();
  if (/:([ \t]|$)/.test(plain)) throw new YamlError(line, `": " inside a plain value - ${QUOTE_IT}`);
  return typed(plain);
}

function flowList(text, line) {
  const items = [];
  let i = 1;
  const skip = () => {
    while (text[i] === ' ' || text[i] === '\t') i += 1;
  };
  skip();
  if (text[i] === ']') i += 1;
  else {
    for (;;) {
      skip();
      const c = text[i];
      if (c === '"' || c === "'") {
        const { value, end } = readQuoted(text, i, line);
        items.push(value);
        i = end;
      } else if (c === '[' || c === '{') {
        throw new YamlError(line, 'nested lists or mappings inside [...] are not supported');
      } else {
        const raw = text.slice(i).match(/^[^,\]]*/)[0];
        const item = raw.trim();
        if (!item) throw new YamlError(line, 'an empty item in [...]');
        if (/[ \t]#|[{}[]/.test(raw)) throw new YamlError(line, `"${item}" in [...] - put the item in double quotes`);
        items.push(plainScalar(item, line));
        i += raw.length;
      }
      skip();
      if (text[i] === ',') {
        i += 1;
        skip();
        if (text[i] === ']') {
          i += 1;
          break;
        }
        continue;
      }
      if (text[i] === ']') {
        i += 1;
        break;
      }
      throw new YamlError(line, 'a list in [...] must end with ] on the same line');
    }
  }
  restIsComment(text.slice(i), line, ']');
  return items;
}

function inlineValue(text, line) {
  if (text[0] === '"' || text[0] === "'") {
    const { value, end } = readQuoted(text, 0, line);
    restIsComment(text.slice(end), line, 'the closing quote');
    return value;
  }
  if (text[0] === '[') return flowList(text, line);
  return plainScalar(text, line);
}

class Parser {
  constructor(text) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    if (lines.length > 1 && lines.at(-1) === '') lines.pop();
    this.lines = lines.map((raw, i) => ({ raw, number: i + 1 }));
    this.pos = 0;
  }

  /** The next line that is neither blank nor a comment, or null. */
  peek() {
    for (; this.pos < this.lines.length; this.pos += 1) {
      const line = this.lines[this.pos];
      if (line.indent === undefined) {
        const [, spaces, content] = line.raw.match(/^( *)([^]*)$/);
        line.indent = spaces.length;
        line.content = content.trimEnd();
        line.blank = !line.content.trim() || line.content.trimStart().startsWith('#');
        if (!line.blank && /^\t/.test(content)) throw new YamlError(line.number, 'a tab in the indentation - indent with spaces');
      }
      if (!line.blank) return line;
    }
    return null;
  }

  document() {
    const first = this.peek();
    if (!first) return null;
    if (/^(---|\.\.\.)(\s|$)/.test(first.content)) throw new YamlError(first.number, 'document markers (--- or ...) are not supported');
    if (first.indent !== 0) throw new YamlError(first.number, 'the file must start at the first column');
    const value = this.block();
    const rest = this.peek();
    if (rest) throw new YamlError(rest.number, rest.indent ? 'unexpected indentation' : 'unexpected text');
    return value;
  }

  block() {
    const line = this.peek();
    return isItem(line.content) ? this.list(line.indent) : this.mapping(line.indent);
  }

  mapping(indent) {
    const map = {};
    LINE_OF.set(map, this.peek().number);
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) {
        throw new YamlError(line.number, 'unexpected indentation - a value cannot continue on the next line (keep it on one line or use |)');
      }
      if (isItem(line.content)) throw new YamlError(line.number, 'a list item where a key was expected');
      const match = line.content.match(KEY);
      if (!match) {
        const hint = /^["']/.test(line.content) ? 'quoted keys are not supported' : 'expected "key: value"';
        throw new YamlError(line.number, hint);
      }
      const [, key, rest] = match;
      if (key === '__proto__') throw new YamlError(line.number, 'the key __proto__ is reserved');
      if (Object.hasOwn(map, key)) throw new YamlError(line.number, `key "${key}" repeated`);
      this.pos += 1;
      map[key] = this.value(rest.trim(), indent, line.number, true);
    }
    return map;
  }

  list(indent) {
    const list = [];
    LINE_OF.set(list, this.peek().number);
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) throw new YamlError(line.number, 'unexpected indentation');
      if (!isItem(line.content)) break; // back to the mapping that owns a list written at its own indentation
      const after = line.content.slice(1);
      const spaces = after.match(/^ */)[0].length;
      const body = after.slice(spaces);
      if (KEY.test(body)) {
        // "- key: value": a mapping whose keys start at the column of "key"
        line.indent = indent + 1 + spaces;
        line.content = body;
        list.push(this.mapping(line.indent));
      } else if (isItem(body)) {
        throw new YamlError(line.number, 'a list inside a list item ("- - x") is not supported');
      } else {
        this.pos += 1;
        list.push(this.value(body, indent, line.number, false));
      }
    }
    return list;
  }

  /** The value after "key:" or "- " (text already trimmed); `indent` is the column of the key or the dash. */
  value(text, indent, number, ownsSameIndentList) {
    if (!text || text.startsWith('#')) {
      const next = this.peek();
      if (next && next.indent > indent) return this.block();
      if (next && ownsSameIndentList && next.indent === indent && isItem(next.content)) return this.list(indent);
      return null;
    }
    if (text[0] === '|' || text[0] === '>') return this.literal(text, indent, number);
    return inlineValue(text, number);
  }

  literal(header, indent, number) {
    const match = header.match(/^\|([+-]?)([ \t]+#.*)?$/);
    if (!match) {
      if (header[0] === '>') throw new YamlError(number, 'folded values (>) are not supported - use | or a quoted value');
      throw new YamlError(number, 'a block value starts with |, |- or |+ alone on the line');
    }
    const lines = [];
    let column = null;
    while (this.pos < this.lines.length) {
      const { raw, number: at } = this.lines[this.pos];
      if (!raw.trim()) {
        // Parsers disagree on spaces beyond the indentation of an empty line, so the subset has none.
        if (column !== null && raw.length > column) throw new YamlError(at, 'a line of only spaces inside a | value - remove the spaces');
        lines.push('');
        this.pos += 1;
        continue;
      }
      const spaces = raw.match(/^ */)[0].length;
      if (column === null) {
        if (spaces <= indent) break;
        column = spaces;
      }
      if (spaces < column) {
        if (spaces > indent) throw new YamlError(at, 'a line of a | value is less indented than its first line');
        break;
      }
      lines.push(raw.slice(column));
      this.pos += 1;
    }
    let end = lines.length;
    while (end > 0 && lines[end - 1] === '') end -= 1;
    const body = lines.slice(0, end).join('\n');
    if (!body) return match[1] === '+' ? '\n'.repeat(lines.length) : '';
    if (match[1] === '-') return body;
    if (match[1] === '+') return `${body}${'\n'.repeat(lines.length - end + 1)}`;
    return `${body}\n`;
  }
}

/** Parses the YAML subset; throws YamlError with a line number. */
export function parseYaml(text) {
  return new Parser(text).document();
}

const isMapping = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => v === null || ['string', 'boolean', 'number'].includes(typeof v);
const RESERVED_WORD = /^(true|false|yes|no|on|off|y|n|null|~)$/i;
// Whole values that YAML 1.1 or 1.2 reads as a number (12, 1e5, 0x1f, 1:30, .inf) or a timestamp.
const NUMBER_LIKE = /^(?:[-+]?(?:[0-9][0-9_]*(?:[.:][0-9_]*)*(?:[eE][-+]?[0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+]?[0-9]+)?|\.inf)|\.nan|0x[0-9a-f_]+|0o[0-7_]+|0b[01_]+)$/i;
const TIMESTAMP_LIKE = /^\d{4}-\d\d?-\d\d?(?:[Tt ]|$)/;

/** Whether a string can be written without quotes and every YAML parser reads it back as the same text. */
function plainSafe(s, flow) {
  if (!s || /^[-?:,[\]{}#&*!|>'"%@`\s]/.test(s) || /\s$/.test(s)) return false;
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(s) || /:(\s|$)|\s#/.test(s)) return false;
  if (flow && /[,[\]{}]/.test(s)) return false;
  if (RESERVED_WORD.test(s)) return false;
  return !NUMBER_LIKE.test(s) && (!TIMESTAMP_LIKE.test(s) || DATE.test(s));
}

function scalarText(value, flow = false) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'string') return String(value);
  return plainSafe(value, flow) ? value : JSON.stringify(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Lines of a multi-line string as a | block, or null when only a quoted value keeps it exact. */
function literalLines(value, pad) {
  if (!/^[^\s]/.test(value) || /[\r\u2028\u2029]/.test(value) || /\n\n+$/.test(value)) return null;
  const text = value.endsWith('\n') ? value.slice(0, -1) : value;
  const lines = text.split('\n');
  if (/^[ \t]/.test(lines[0]) || lines.some((line) => /^\s+$/.test(line) || /^\t/.test(line))) return null;
  return { header: value.endsWith('\n') ? '|' : '|-', lines: lines.map((line) => (line ? `${pad}${line}` : '')) };
}

function orderedKeys(map, order) {
  const known = order.filter((key) => Object.hasOwn(map, key));
  return [...known, ...Object.keys(map).filter((key) => !order.includes(key))];
}

const ORDER = { tasks: TASK_KEYS, verification: VERIFICATION_KEYS };
// Short lists of ids and names stay on one line; sentences (done_when) always get one line per item.
const FLOW_KEYS = new Set(['depends_on', 'gates', 'read', 'failed']);

function dumpValue(head, value, indent, key) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (!value.length) return [`${head} []`];
    if (FLOW_KEYS.has(key) && value.every(isScalar) && value.every((v) => typeof v !== 'string' || !v.includes('\n'))) {
      const flow = `[${value.map((v) => scalarText(v, true)).join(', ')}]`;
      if (head.length + 1 + flow.length <= 110) return [`${head} ${flow}`];
    }
    return [head, ...value.flatMap((item) => dumpItem(item, indent + 2, ORDER[key] ?? []))];
  }
  if (isMapping(value)) return [head, ...dumpMapping(value, indent + 2, ORDER[key] ?? [])];
  if (key === 'format' && /^\d+$/.test(String(value))) return [`${head} ${value}`];
  if (typeof value === 'string' && value.includes('\n')) {
    const literal = literalLines(value, `${pad}  `);
    if (literal) return [`${head} ${literal.header}`, ...literal.lines];
  }
  return [`${head} ${scalarText(value)}`];
}

function dumpItem(item, indent, order) {
  const pad = ' '.repeat(indent);
  if (isMapping(item)) {
    const lines = dumpMapping(item, indent + 2, order);
    if (!lines.length) throw new Error('an empty mapping cannot be written in the queue format');
    lines[0] = `${pad}- ${lines[0].slice(indent + 2)}`;
    return lines;
  }
  return dumpValue(`${pad}-`, item, indent, null);
}

function dumpMapping(map, indent, order) {
  const pad = ' '.repeat(indent);
  return orderedKeys(map, order).flatMap((key) => (map[key] === undefined ? [] : dumpValue(`${pad}${key}:`, map[key], indent, key)));
}

/** Writes a value in the canonical layout (2 spaces, short lists inline, | blocks for several lines). */
export function dumpYaml(value, header = '') {
  const body = dumpMapping(value, 0, TOP_KEYS).join('\n');
  return `${header}${body}\n`;
}

/** The comment block at the top of a file (kept when a tool rewrites the file). */
export function headerOf(text) {
  const lines = text.split(/\r?\n/);
  const end = lines.findIndex((line) => line.trim() && !line.trim().startsWith('#'));
  return end <= 0 ? '' : `${lines.slice(0, end).join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Queue state

const list = (value) => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

/** A task entry with defaults, for reading; the raw mapping stays in `raw` for writing back. */
export function normalizeTask(raw) {
  const t = isMapping(raw) ? raw : {};
  const text = (v) => (v === null || v === undefined ? null : String(v));
  return {
    raw: t,
    line: lineOf(t),
    id: text(t.id) ?? '',
    title: text(t.title) ?? '',
    kind: text(t.kind) ?? 'task',
    spec: text(t.spec),
    depends_on: list(t.depends_on).map(String),
    status: text(t.status) ?? '',
    date: text(t.date),
    commit: text(t.commit),
    gates: list(t.gates).map(String),
    read: list(t.read).map(String),
    scope: text(t.scope),
    done_when: list(t.done_when).map(String),
    note: text(t.note),
  };
}

/** Reads <dir>/state.yaml: { path, text, doc, tasks, error } - `error` is a parse or shape error, or null. */
export function readQueue(dir) {
  const path = join(dir, STATE_FILE);
  const result = { dir, name: basename(resolve(dir)), path, text: '', doc: null, tasks: [], error: null };
  if (!existsSync(path)) {
    const old = ['state.md', 'stan.md'].find((file) => existsSync(join(dir, file)));
    result.error = old ? `${old}: an older queue format - ${MIGRATE_HINT}` : `missing ${path}`;
    return result;
  }
  result.text = readFileSync(path, 'utf8');
  try {
    result.doc = parseYaml(result.text);
  } catch (error) {
    if (!(error instanceof YamlError)) throw error;
    result.error = `${STATE_FILE}: ${error.message}`;
    return result;
  }
  if (!isMapping(result.doc)) {
    result.error = `${STATE_FILE}: the file must be a mapping with format and tasks`;
    return result;
  }
  if (!Array.isArray(result.doc.tasks ?? [])) {
    result.error = `${STATE_FILE}: tasks must be a list of entries ("- id: ...")`;
    return result;
  }
  result.tasks = (result.doc.tasks ?? []).map(normalizeTask);
  return result;
}

/** Writes the queue back in the canonical layout, keeping the comment block at the top. */
export function writeQueue(queue) {
  const text = dumpYaml(queue.doc, headerOf(queue.text));
  writeFileSync(queue.path, text);
  queue.text = text;
  return text;
}

export function specSections(text) {
  return [...text.matchAll(/^### (T\d+-[A-Za-z0-9]+)\b/gm)].map((m) => m[1]);
}

/** The next free derived id of a task: parent + a letter (T05-01 -> T05-01a), then two letters. */
export function derivedId(ids, parent) {
  const taken = new Set(ids);
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  for (const a of letters) if (!taken.has(`${parent}${a}`)) return `${parent}${a}`;
  for (const a of letters) for (const b of letters) if (!taken.has(`${parent}${a}${b}`)) return `${parent}${a}${b}`;
  throw new Error(`no free derived id for ${parent}`);
}

function crossResolver(dir) {
  const cache = new Map();
  return (dep) => {
    const [queue, id] = dep.split('/');
    if (!cache.has(queue)) cache.set(queue, readQueue(join(dirname(resolve(dir)), queue)));
    const other = cache.get(queue);
    return other.error ? null : (other.tasks.find((t) => t.id === id) ?? null);
  };
}

function isOpen(task) {
  return OPEN_STATUSES.has(task.status);
}

function lintTask(task, report) {
  const at = `${STATE_FILE}:${task.line} ${task.id || '(no id)'}`;
  const unknown = Object.keys(task.raw).filter((key) => !TASK_KEYS.includes(key));
  if (unknown.length) report.error(`${at}: unknown key ${unknown.join(', ')} - allowed: ${TASK_KEYS.join(', ')}`);
  for (const [key, value] of Object.entries(task.raw)) {
    if (LIST_KEYS.has(key)) {
      if (value !== null && !Array.isArray(value)) report.error(`${at}: ${key} is a list - write [${value}] or one "- item" per line`);
      else if (list(value).some((item) => typeof item !== 'string')) {
        report.error(`${at}: every item of ${key} is text - put an item with ": " in double quotes`);
      }
    } else if (value !== null && typeof value !== 'string') {
      report.error(`${at}: ${key} is text, got ${Array.isArray(value) ? 'a list' : typeof value === 'object' ? 'a mapping' : value}`);
    }
  }
  if (!ID.test(task.id)) report.error(`${at}: id does not match T<NN>-<kk>`);
  if (!task.title.trim()) report.error(`${at}: missing title`);
  if (!KINDS.includes(task.kind)) report.error(`${at}: kind "${task.kind}" not one of: ${KINDS.join(', ')}`);
  if (!STATUSES.includes(task.status)) report.error(`${at}: status "${task.status}" not one of: ${STATUSES.join(', ')}`);
  const userKind = USER_KINDS.includes(task.kind);
  if (userKind && !['waiting', 'done'].includes(task.status)) {
    report.error(`${at}: a ${task.kind} task is waiting or done (the user closes it), not ${task.status}`);
  }
  if (!userKind && task.status === 'waiting') {
    report.error(`${at}: waiting is for user tasks (decision, action, session, check) - an agent task waits through depends_on`);
  }
  if (task.commit !== null && !COMMIT.test(task.commit)) report.error(`${at}: commit "${task.commit}" is not a hash`);
  if (task.date !== null && !DATE.test(task.date)) report.warn(`${at}: date "${task.date}" (YYYY-MM-DD)`);
  if (task.kind === 'fix' && !task.gates.length) report.error(`${at}: a fix task names its gates (gates: [test])`);
  if (task.kind !== 'fix' && task.gates.length) report.error(`${at}: gates belong only to fix tasks`);
  if (task.kind === 'check' && task.status === 'waiting' && !task.done_when.length) {
    report.error(`${at}: a check task lists what to check in done_when`);
  }
  if (task.kind === 'decision' && task.status === 'waiting' && !task.note) {
    report.warn(`${at}: a decision task should give the options and a recommendation in note`);
  }
}

function lintDefinitions(dir, tasks, report) {
  const sectionsOf = new Map();
  const specs = new Set(tasks.map((t) => t.spec).filter(Boolean));
  for (const spec of specs) {
    const path = join(dir, spec);
    if (!existsSync(path)) {
      const open = tasks.filter((t) => t.spec === spec && isOpen(t) && AGENT_KINDS.includes(t.kind) && !t.scope).map((t) => t.id);
      if (open.length) report.error(`${STATE_FILE}: spec ${spec} does not exist, but ${open.join(', ')} still need it`);
      else report.warn(`${STATE_FILE}: spec ${spec} does not exist (no open task needs a section from it)`);
      continue;
    }
    const sections = specSections(readFileSync(path, 'utf8'));
    sectionsOf.set(spec, new Set(sections));
    const ids = new Set(tasks.map((t) => t.id));
    for (const id of sections) if (!ids.has(id)) report.error(`${spec}: section ### ${id} has no task in ${STATE_FILE}`);
  }
  for (const task of tasks.filter((t) => AGENT_KINDS.includes(t.kind) && isOpen(t))) {
    const at = `${STATE_FILE}:${task.line} ${task.id}`;
    const inSpec = Boolean(task.spec && sectionsOf.get(task.spec)?.has(task.id));
    const inline = Boolean(task.scope || task.done_when.length);
    if (inSpec && inline) report.error(`${at}: defined twice - a ### section in ${task.spec} and scope/done_when here`);
    else if (inline && !(task.scope && task.done_when.length)) report.error(`${at}: an inline task needs both scope and done_when`);
    else if (!inSpec && !inline) {
      // A todo without a definition would be handed out with nothing to do; a blocked one only when reopened.
      const where = task.spec ? `a ### ${task.id} section in ${task.spec}` : 'a spec with a ### section';
      const message = `${at}: ${task.status} task without a definition - ${where}, or scope and done_when here`;
      if (task.status === 'todo') report.error(message);
      else report.warn(message);
    }
    if (task.kind === 'fix' && !inline) report.error(`${at}: a fix task is defined inline (scope, done_when)`);
  }
}

function lintDeps(tasks, opts, report) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const task of tasks) {
    const at = `${STATE_FILE}:${task.line} ${task.id}`;
    for (const dep of task.depends_on) {
      if (dep.includes('/')) {
        if (!opts.crossDeps) report.error(`${at}: dependency ${dep} is in another queue, but cross_deps is off`);
        else if (!opts.resolveCross(dep)) report.error(`${at}: dependency ${dep} does not exist`);
      } else if (!byId.has(dep)) {
        report.error(`${at}: dependency "${dep}" does not exist in the queue`);
      } else if (dep === task.id) {
        report.error(`${at}: depends on itself`);
      }
    }
  }
  // A cycle never becomes ready, so the loop would stop silently.
  const state = new Map();
  const visit = (id, path) => {
    if (state.get(id) === 'done') return null;
    if (state.get(id) === 'active') return [...path.slice(path.indexOf(id)), id];
    state.set(id, 'active');
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!byId.has(dep) || dep === id) continue;
      const cycle = visit(dep, [...path, id]);
      if (cycle) return cycle;
    }
    state.set(id, 'done');
    return null;
  };
  for (const id of byId.keys()) {
    const cycle = visit(id, []);
    if (cycle) {
      report.error(`${STATE_FILE}: dependency cycle ${cycle.join(' -> ')}`);
      break;
    }
  }
}

function lintVerification(doc, report) {
  const v = doc.verification;
  if (v === undefined || v === null) return;
  if (!isMapping(v)) {
    report.error(`${STATE_FILE}: verification is a mapping (written by gates.mjs)`);
    return;
  }
  const unknown = Object.keys(v).filter((key) => !VERIFICATION_KEYS.includes(key));
  if (unknown.length) report.error(`${STATE_FILE}: verification: unknown key ${unknown.join(', ')}`);
  if (!['green', 'red'].includes(v.status)) report.error(`${STATE_FILE}: verification.status "${v.status}" (green or red)`);
  if (typeof v.commit !== 'string' || !COMMIT.test(v.commit)) report.error(`${STATE_FILE}: verification.commit "${v.commit}" is not a hash`);
  if (v.failed !== undefined && v.failed !== null && !Array.isArray(v.failed)) report.error(`${STATE_FILE}: verification.failed is a list`);
  if (v.since !== undefined && v.since !== null && !COMMIT.test(String(v.since))) report.error(`${STATE_FILE}: verification.since "${v.since}" is not a hash`);
}

export function lintQueue(dir, opts = {}) {
  const errors = [];
  const warnings = [];
  const report = { error: (m) => errors.push(m), warn: (m) => warnings.push(m) };
  const queue = readQueue(dir);
  if (queue.error) return { rows: 0, errors: [queue.error], warnings };
  const { doc, tasks } = queue;
  const unknown = Object.keys(doc).filter((key) => !TOP_KEYS.includes(key));
  if (unknown.length) report.error(`${STATE_FILE}: unknown top-level key ${unknown.join(', ')} - allowed: ${TOP_KEYS.join(', ')}`);
  if (String(doc.format) !== FORMAT) report.error(`${STATE_FILE}: format "${doc.format ?? ''}" - this tool reads format ${FORMAT}`);
  const ids = new Set();
  for (const task of tasks) {
    lintTask(task, report);
    if (ids.has(task.id)) report.error(`${STATE_FILE}:${task.line} ${task.id}: duplicate id`);
    ids.add(task.id);
  }
  lintDeps(tasks, { crossDeps: Boolean(opts.crossDeps), resolveCross: opts.resolveCross ?? crossResolver(dir) }, report);
  lintDefinitions(dir, tasks, report);
  lintVerification(doc, report);
  if (existsSync(join(dir, 'checks.md'))) {
    report.warn('checks.md is not part of format 3 - things to check are check tasks in state.yaml (volante-kit migrate converts them)');
  }
  return { rows: tasks.length, errors, warnings };
}

export function formatResult(dir, { rows, errors, warnings }) {
  const counts = [`${rows} tasks`, errors.length && `${errors.length} errors`, warnings.length && `${warnings.length} warnings`];
  const head = `${errors.length ? 'FAIL' : 'OK  '} ${dir} (${counts.filter(Boolean).join(', ')})`;
  return [head, ...errors.map((e) => `  - ${e}`), ...warnings.map((w) => `  ~ ${w}`)].join('\n');
}

/** The task the loop takes next: the first todo task of an agent kind (or of `opts.kind`) whose dependencies are done. */
export function nextTask(queue, opts = {}) {
  const byId = new Map(queue.tasks.map((t) => [t.id, t]));
  const resolveCross = opts.resolveCross ?? crossResolver(queue.dir);
  const done = (dep) => (dep.includes('/') ? resolveCross(dep)?.status === 'done' : byId.get(dep)?.status === 'done');
  const kinds = opts.kind ? [opts.kind] : AGENT_KINDS;
  return queue.tasks.find((t) => kinds.includes(t.kind) && t.status === 'todo' && t.depends_on.every(done)) ?? null;
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/**
 * Committed work that no gate run has verified yet: done tasks of an agent kind whose commit came after the last
 * green gate run (verification.commit). Never verified = every done task with a commit. Red = pending.
 */
export function pendingVerification(queue) {
  const v = isMapping(queue.doc?.verification) ? queue.doc.verification : null;
  const committed = queue.tasks.filter((t) => AGENT_KINDS.includes(t.kind) && t.status === 'done' && t.commit);
  if (!v?.commit) {
    return { pending: committed.length > 0, tasks: committed.map((t) => t.id), reason: 'no gate run recorded' };
  }
  let since;
  try {
    // After a rebase or an amend the recorded commit is no longer an ancestor of HEAD: nothing here is verified.
    git(queue.dir, ['merge-base', '--is-ancestor', v.commit, 'HEAD']);
    since = git(queue.dir, ['rev-list', `${v.commit}..HEAD`]).split('\n').filter(Boolean);
  } catch {
    return { pending: committed.length > 0, tasks: committed.map((t) => t.id), reason: `commit ${v.commit} of the last gate run is not in the history of HEAD` };
  }
  const after = committed.filter((t) => since.some((hash) => hash.startsWith(t.commit)));
  if (v.status !== 'green') return { pending: true, tasks: after.map((t) => t.id), reason: `gates red at ${v.commit} (${list(v.failed).join(', ')})` };
  return { pending: after.length > 0, tasks: after.map((t) => t.id), reason: `green at ${v.commit}` };
}

// ---------------------------------------------------------------------------------------------------------------
// One task's context, and what an uncommitted state.yaml holds

/** Sections 1-4 of a spec (everything before the `## 5.` heading, or before the first task heading). */
export function specContext(text) {
  const lines = text.split('\n');
  let end = lines.findIndex((line) => /^##\s+5\b/.test(line));
  if (end === -1) end = lines.findIndex((line) => /^###\s+T\d+-/.test(line));
  return (end === -1 ? lines : lines.slice(0, end)).join('\n').trim();
}

/** The `### <id>` section of a spec, up to the next heading of level 1-3; null when there is none. */
export function taskSection(text, id) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`### ${id}`) && /^\s|^$/.test(line.slice(4 + id.length)));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n').trim();
}

/**
 * Everything one run needs from the queue, in one text: the entry, its definition (the spec section or the inline
 * scope), the status and note of every dependency, and sections 1-4 of its spec. The files in `Read` are not included.
 */
export function showTask(queue, id, opts = {}) {
  const task = queue.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`${STATE_FILE}: no task ${id}`);
  const byId = new Map(queue.tasks.map((t) => [t.id, t]));
  const resolveCross = opts.resolveCross ?? crossResolver(queue.dir);
  const out = [`# ${task.id} ${task.title}`, '', `queue: ${queue.dir}`, `kind: ${task.kind}`, `status: ${task.status}`];
  if (task.spec) out.push(`spec: ${task.spec}`);
  if (task.commit) out.push(`commit: ${task.commit}`);
  if (task.gates.length) out.push(`gates: ${task.gates.join(', ')}`);
  if (task.note) out.push(`note: ${task.note.replace(/\n/g, '\n  ')}`);
  out.push('', '## Dependencies', '');
  if (!task.depends_on.length) out.push('none');
  for (const dep of task.depends_on) {
    const t = dep.includes('/') ? resolveCross(dep) : byId.get(dep);
    out.push(t ? `- ${dep} (${t.status}) ${t.title}${t.note ? `\n  note: ${t.note.replace(/\n/g, '\n  ')}` : ''}` : `- ${dep}: not found`);
  }
  let spec = null;
  if (task.spec) {
    const path = join(queue.dir, task.spec);
    spec = existsSync(path) ? readFileSync(path, 'utf8') : null;
  }
  out.push('', '## Definition', '');
  if (task.scope || task.done_when.length || task.read.length) {
    if (task.read.length) out.push('Read:', ...task.read.map((r) => `- ${r}`), '');
    if (task.scope) out.push('Scope:', task.scope, '');
    if (task.done_when.length) out.push('Done when:', ...task.done_when.map((d) => `- ${d}`));
  } else if (spec) {
    out.push(taskSection(spec, task.id) ?? `(no ### ${task.id} section in ${task.spec})`);
  } else {
    out.push(task.spec ? `(${task.spec} is missing)` : '(no definition)');
  }
  if (spec) out.push('', `## Spec ${task.spec}, sections 1-4`, '', specContext(spec));
  return `${out.join('\n').trimEnd()}\n`;
}

/** The entries without their `commit` field, to compare two versions of a state file. */
function withoutHashes(doc) {
  const tasks = Array.isArray(doc?.tasks) ? doc.tasks.map((t) => (isMapping(t) ? Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'commit')) : t)) : doc?.tasks;
  return JSON.stringify({ ...doc, tasks });
}

/**
 * What the uncommitted change of state.yaml is: `none`, `hashes` (only `commit` fields were recorded - by spec-batch
 * or the loop after a task commit, waiting for the next commit of the file), `other`, or `untracked` (a new or local
 * file). The comparison is of the parsed content, so a layout change alone is no change.
 */
export function uncommittedChange(queue) {
  let before;
  try {
    // `HEAD:./<file>` is relative to the -C directory, so the queue may sit anywhere in the repo.
    before = execFileSync('git', ['-C', queue.dir, 'show', `HEAD:./${STATE_FILE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return 'untracked';
  }
  if (before === queue.text) return 'none';
  let old;
  try {
    old = parseYaml(before);
  } catch {
    return 'other';
  }
  if (JSON.stringify(old) === JSON.stringify(queue.doc)) return 'none';
  return withoutHashes(old) === withoutHashes(queue.doc) ? 'hashes' : 'other';
}

/**
 * What a code review of the queues covers: the files changed by the recorded task commits (the most changed first),
 * each with its tasks from the oldest commit to the newest, and the specs of those tasks. Read from the commits in
 * state.yaml, not from a branch diff: that would be empty on the base branch and would mix in other people's work.
 * `since` keeps only the commits after it. Queue files are left out; `missing` lists commits git does not know.
 */
export function reviewScope(queues, { since = null } = {}) {
  const files = new Map();
  const specs = new Set();
  const missing = [];
  const commits = new Map();
  const prefixes = queues.map((q) => git(q.dir, ['rev-parse', '--show-prefix']));
  const after = since ? new Set(git(queues[0].dir, ['rev-list', `${since}..HEAD`]).split('\n')) : null;
  queues.forEach((queue, i) => {
    for (const task of queue.tasks) {
      if (!AGENT_KINDS.includes(task.kind) || !task.commit) continue;
      const name = `${queue.name}/${task.id}`;
      let hash;
      try {
        hash = git(queue.dir, ['rev-parse', '--verify', '--quiet', `${task.commit}^{commit}`]);
      } catch {
        missing.push(`${name} ${task.commit}`);
        continue;
      }
      if (after && !after.has(hash)) continue;
      commits.set(hash, [...(commits.get(hash) ?? []), name]);
      if (task.spec && existsSync(join(queue.dir, task.spec))) specs.add(`${prefixes[i]}${task.spec}`);
    }
  });
  if (commits.size) {
    const args = ['-C', queues[0].dir, '-c', 'core.quotePath=false', 'log', '--no-walk=sorted', '--no-renames', '--numstat', '--format=commit %H', ...commits.keys()];
    const log = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
    let hash = null;
    for (const line of log.split('\n')) {
      if (line.startsWith('commit ')) hash = line.slice(7);
      const [, added, removed, path] = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/) ?? [];
      if (!path || prefixes.some((prefix) => path.startsWith(prefix))) continue;
      const entry = files.get(path) ?? { path, added: 0, removed: 0, tasks: [] };
      entry.added += Number(added) || 0;
      entry.removed += Number(removed) || 0;
      entry.tasks.unshift(...commits.get(hash).map((name) => `${name} ${hash.slice(0, 9)}`));
      files.set(path, entry);
    }
  }
  const size = (file) => file.added + file.removed;
  return { files: [...files.values()].sort((a, b) => size(b) - size(a) || (a.path < b.path ? -1 : 1)), specs: [...specs], commits: commits.size, missing };
}

function formatScope({ files, specs, commits, missing }) {
  return [
    `${files.length} files, ${commits} task commits`,
    ...specs.map((spec) => `spec ${spec}`),
    ...missing.map((item) => `missing ${item} (git does not know this commit)`),
    ...files.map((file) => `${file.path}  +${file.added} -${file.removed}  ${file.tasks.join(', ')}`),
  ].join('\n');
}

function statusLine(queue, opts) {
  if (queue.error) return `${queue.name}: ${queue.error}`;
  const count = (fn) => queue.tasks.filter(fn).length;
  const agentTodo = (t) => AGENT_KINDS.includes(t.kind) && t.status === 'todo';
  const next = nextTask(queue, opts);
  const byId = new Map(queue.tasks.map((t) => [t.id, t]));
  const resolveCross = opts.resolveCross ?? crossResolver(queue.dir);
  const isDone = (dep) => (dep.includes('/') ? resolveCross(dep)?.status === 'done' : byId.get(dep)?.status === 'done');
  const ready = count((t) => agentTodo(t) && t.depends_on.every(isDone));
  const parts = [
    `ready ${ready}`,
    `later ${count(agentTodo) - ready}`,
    `waiting for the user ${count((t) => t.status === 'waiting')}`,
    `blocked ${count((t) => t.status === 'blocked')}`,
    `done ${count((t) => t.status === 'done')}/${queue.tasks.length}`,
  ];
  const v = pendingVerification(queue);
  const verification = v.pending ? `verification pending (${v.reason}; ${v.tasks.length} tasks)` : `verification ${v.reason}`;
  return `${queue.name}: ${parts.join(', ')}; ${verification}${next ? `; next ${next.id}` : ''}`;
}

const SETTABLE = new Set(['title', 'kind', 'spec', 'depends_on', 'status', 'date', 'commit', 'note']);

/** Changes fields of one task and writes the file back (canonical layout). Returns the task's raw entry. */
export function setFields(queue, id, assignments) {
  const entry = queue.tasks.find((t) => t.id === id)?.raw;
  if (!entry) throw new Error(`${STATE_FILE}: no task ${id}`);
  for (const assignment of assignments) {
    const eq = assignment.indexOf('=');
    const key = eq === -1 ? assignment : assignment.slice(0, eq);
    if (!SETTABLE.has(key)) throw new Error(`cannot set "${key}" - allowed: ${[...SETTABLE].join(', ')}`);
    const value = eq === -1 ? '' : assignment.slice(eq + 1);
    if (key === 'depends_on') entry[key] = value.split(',').map((v) => v.trim()).filter(Boolean);
    else entry[key] = value === '' || value === 'null' ? null : value;
  }
  writeQueue(queue);
  return entry;
}

function main(argv) {
  const [command, ...rest] = argv;
  const crossDeps = rest.includes('--cross-deps');
  const kindAt = rest.indexOf('--kind');
  const kind = kindAt === -1 ? null : rest[kindAt + 1];
  if (kindAt !== -1 && !AGENT_KINDS.includes(kind)) throw new Error(`--kind ${kind ?? ''}: one of ${AGENT_KINDS.join(', ')}`);
  const sinceAt = rest.indexOf('--since');
  const since = sinceAt === -1 ? null : rest[sinceAt + 1];
  if (sinceAt !== -1 && (command !== 'files' || !since)) throw new Error('--since <commit> belongs to the files command');
  const isFlag = (i) => [kindAt, sinceAt].some((at) => at !== -1 && (i === at || i === at + 1));
  const args = rest.filter((arg, i) => arg !== '--cross-deps' && !isFlag(i));
  const usage = () => {
    process.stderr.write('usage: queue.mjs lint|next|status|pending <queue dir> [...] [--cross-deps]\n       queue.mjs next <queue dir> [--kind task|fix]\n       queue.mjs set <queue dir> <id> key=value [...]\n       queue.mjs show <queue dir> <id>\n       queue.mjs changes <queue dir>\n       queue.mjs files <queue dir> [...] [--since <commit>]\n');
    return 2;
  };
  if (!args.length) return usage();
  if (command === 'lint') {
    const results = args.map((dir) => [dir, lintQueue(dir, { crossDeps })]);
    process.stdout.write(`${results.map(([dir, result]) => formatResult(dir, result)).join('\n')}\n`);
    return results.some(([, result]) => result.errors.length) ? 1 : 0;
  }
  if (command === 'set') {
    const [dir, id, ...assignments] = args;
    if (!id || !assignments.length) return usage();
    const queue = readQueue(dir);
    if (queue.error) throw new Error(`${dir}: ${queue.error}`);
    setFields(queue, id, assignments);
    const result = lintQueue(dir, { crossDeps });
    process.stdout.write(`${formatResult(dir, result)}\n`);
    return result.errors.length ? 1 : 0;
  }
  if (command === 'show') {
    const [dir, id] = args;
    if (!id) return usage();
    const queue = readQueue(dir);
    if (queue.error) throw new Error(`${dir}: ${queue.error}`);
    process.stdout.write(showTask(queue, id));
    return 0;
  }
  if (command === 'changes') {
    const queue = readQueue(args[0]);
    if (queue.error) throw new Error(`${args[0]}: ${queue.error}`);
    process.stdout.write(`${uncommittedChange(queue)}\n`);
    return 0;
  }
  const queues = args.map(readQueue);
  const broken = queues.filter((q) => q.error);
  if (command !== 'status' && broken.length) {
    process.stderr.write(`${broken.map((q) => `${q.dir}: ${q.error}`).join('\n')}\n`);
    return 1;
  }
  if (command === 'files') {
    process.stdout.write(`${formatScope(reviewScope(queues, { since }))}\n`);
    return 0;
  }
  if (command === 'next') {
    const task = nextTask(queues[0], { kind });
    if (task) process.stdout.write(`${task.id} ${task.kind} ${task.spec ?? '-'}\n`);
    return 0;
  }
  if (command === 'status') {
    process.stdout.write(`${queues.map((q) => statusLine(q, {})).join('\n')}\n`);
    return 0;
  }
  if (command === 'pending') {
    const results = queues.map((q) => [q, pendingVerification(q)]);
    for (const [q, r] of results) {
      process.stdout.write(`${q.name}: ${r.pending ? `pending - ${r.reason}; tasks: ${r.tasks.join(', ') || '-'}` : `verified - ${r.reason}`}\n`);
    }
    return results.some(([, r]) => r.pending) ? 0 : 1;
  }
  return usage();
}

// The skill in a repo is sometimes behind a symlink (.claude/skills -> .agents/skills), and Node reports
// import.meta.url after realpath.
const entry = process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href;
if (entry === import.meta.url) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`queue.mjs: ${error.message}\n`);
    process.exit(2);
  }
}
