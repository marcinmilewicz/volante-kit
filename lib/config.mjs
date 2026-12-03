import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KIT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA = JSON.parse(readFileSync(join(KIT_ROOT, 'config.schema.json'), 'utf8'));
export const KIT_VERSION = JSON.parse(readFileSync(join(KIT_ROOT, 'package.json'), 'utf8')).version;
export const FORMAT = SCHEMA.properties.format.enum.at(-1);

// Project addendum: only these sections, only appended to the core, with a length limit. A project never replaces
// core steps - when it needs different behavior, the core changes (and then every repo gets it).
export const ADDENDUM_FILE = 'addendum.md';
export const ADDENDUM_SECTIONS = {
  'Hard rules': 'hard_rules',
  Verification: 'verification',
  Acceptance: 'acceptance',
  Review: 'review',
};
export const ADDENDUM_MAX_LINES = 60;

const TYPE_CHECKS = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  boolean: (v) => typeof v === 'boolean',
  integer: Number.isInteger,
};

function validateNode(schema, value, path, errors) {
  if (schema.type && !TYPE_CHECKS[schema.type](value)) {
    errors.push(`${path}: expected ${schema.type}, got ${JSON.stringify(value)}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: allowed ${schema.enum.join(' | ')}, got ${JSON.stringify(value)}`);
  }
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  }
  if (schema.type === 'array') {
    value.forEach((item, index) => validateNode(schema.items, item, `${path}[${index}]`, errors));
  }
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing required key`);
    }
    for (const [key, child] of Object.entries(value)) {
      const childSchema = schema.properties?.[key];
      if (!childSchema) {
        errors.push(`${path}.${key}: unknown key - projects cannot add their own settings; a new setting is a change in volante-kit`);
      } else {
        validateNode(childSchema, child, `${path}.${key}`, errors);
      }
    }
  }
}

export function validateConfig(config) {
  if (TYPE_CHECKS.object(config) && Number.isInteger(config.format) && config.format < FORMAT) {
    return [`config.format: ${config.format} is an older format - run \`volante-kit migrate <repo>\` (docs/FORMAT.md, "Migration")`];
  }
  const errors = [];
  validateNode(SCHEMA, config, 'config', errors);
  const gates = [...(config?.verify?.gates ?? []), ...(config?.verify?.final ?? [])];
  const names = gates.map((gate) => gate?.name).filter(Boolean);
  const repeated = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
  if (repeated.length && !errors.length) errors.push(`config.verify: gate name ${repeated.join(', ')} used twice (gates and final share one namespace)`);
  return errors;
}

function withDefaults(schema, value) {
  if (schema.type !== 'object') return value === undefined ? structuredClone(schema.default) : value;
  const base = value ?? structuredClone(schema.default ?? {});
  const entries = Object.entries(schema.properties ?? {}).map(([key, child]) => [key, withDefaults(child, base[key])]);
  return Object.fromEntries(entries.filter(([, v]) => v !== undefined));
}

export function applyDefaults(config) {
  return withDefaults(SCHEMA, config);
}

export function parseAddendum(text, where = ADDENDUM_FILE) {
  const errors = [];
  const sections = Object.fromEntries(Object.values(ADDENDUM_SECTIONS).map((key) => [key, '']));
  if (text.includes('{{')) errors.push(`${where}: the {{ marker is reserved for core templates`);
  const parts = text.split(/^## /m);
  const preamble = parts[0].split('\n').filter((line) => line.trim() && !/^# |^<!--.*-->$/.test(line.trim()));
  if (preamble.length) errors.push(`${where}: text before the first ## section (only a # title and <!-- comments --> are allowed)`);
  for (const part of parts.slice(1)) {
    const [heading, ...body] = part.split('\n');
    const name = heading.trim();
    const key = ADDENDUM_SECTIONS[name];
    if (!key) {
      errors.push(`${where}: section "## ${name}" - allowed: ${Object.keys(ADDENDUM_SECTIONS).join(', ')}`);
      continue;
    }
    if (sections[key]) errors.push(`${where}: section "## ${name}" repeated`);
    const content = body.join('\n').trim();
    const lines = content.split('\n').length;
    if (lines > ADDENDUM_MAX_LINES) {
      errors.push(`${where}: section "## ${name}" has ${lines} lines (limit ${ADDENDUM_MAX_LINES}) - the addendum is growing into a fork of the core`);
    }
    if (/^#{1,2} /m.test(content)) errors.push(`${where}: # or ## heading inside section "${name}"`);
    sections[key] = content;
  }
  return { sections, errors };
}

export function loadProject(configPath) {
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  const errors = validateConfig(raw);
  const dir = dirname(configPath);
  const addendumPath = join(dir, ADDENDUM_FILE);
  if (existsSync(join(dir, 'zasady.md')) && !existsSync(addendumPath)) {
    errors.push(`${join(dir, 'zasady.md')}: format 1 addendum - run \`volante-kit migrate\` to rename it to ${ADDENDUM_FILE}`);
  }
  const addendum = parseAddendum(existsSync(addendumPath) ? readFileSync(addendumPath, 'utf8') : '', addendumPath);
  return {
    config: errors.length ? raw : applyDefaults(raw),
    addendum: addendum.sections,
    errors: [...errors, ...addendum.errors],
  };
}
