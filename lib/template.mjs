// Minimal template engine for the core. Deliberately logic-free: conditions are ready-made flags from the context
// (lib/context.mjs), so a template never compares values and a project cannot "program" its way into the core.
//
//   {{a.b}}                         text or number from the context; an unknown variable is an error
//   {{#if a.b}}..{{else}}..{{/if}}  true = non-empty text, non-empty list, true
//   {{#if !a.b}}..{{/if}}           negation
//   {{#each a.b}}..{{.}}..{{/each}} list of strings
//
// A block tag alone on its line disappears together with the line (as in mustache), so conditions leave no blank lines.

const STANDALONE = /^[ \t]*(\{\{(?:#if !?[\w.]+|#each [\w.]+|else|\/if|\/each)\}\})[ \t]*\r?\n/gm;
const EACH = /\{\{#each ([\w.]+)\}\}([\s\S]*?)\{\{\/each\}\}/g;
const INNERMOST_IF = /\{\{#if (!?)([\w.]+)\}\}((?:(?!\{\{#if )[\s\S])*?)\{\{\/if\}\}/;
const VARIABLE = /\{\{([\w.]+)\}\}/g;

export function lookup(context, path, where) {
  let value = context;
  for (const part of path.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) {
      throw new Error(`${where}: unknown variable {{${path}}}`);
    }
    value = value[part];
  }
  return value;
}

function truthy(value) {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

function renderEach(text, context, where) {
  return text.replace(EACH, (_, key, body) => {
    const list = lookup(context, key, where);
    if (!Array.isArray(list)) throw new Error(`${where}: {{#each ${key}}} needs a list`);
    return list.map((item) => body.replaceAll('{{.}}', String(item))).join('');
  });
}

function renderIfs(text, context, where) {
  let out = text;
  for (let match = INNERMOST_IF.exec(out); match; match = INNERMOST_IF.exec(out)) {
    const [whole, negation, key, body] = match;
    const branches = body.split('{{else}}');
    if (branches.length > 2) throw new Error(`${where}: two {{else}} in one {{#if ${key}}}`);
    const condition = truthy(lookup(context, key, where)) !== (negation === '!');
    const chosen = condition ? branches[0] : (branches[1] ?? '');
    out = out.slice(0, match.index) + chosen + out.slice(match.index + whole.length);
  }
  return out;
}

function renderVariables(text, context, where) {
  return text.replace(VARIABLE, (_, key) => {
    const value = lookup(context, key, where);
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`${where}: {{${key}}} is not text`);
    }
    return String(value);
  });
}

export function render(template, context, where = 'template') {
  const standalone = template.replace(STANDALONE, '$1');
  const withLists = renderEach(standalone, context, where);
  const withBranches = renderIfs(withLists, context, where);
  const leftoverBlock = withBranches.match(/\{\{[#/][^}]*\}\}|\{\{else\}\}/);
  if (leftoverBlock) throw new Error(`${where}: unclosed tag ${leftoverBlock[0]}`);
  return renderVariables(withBranches, context, where);
}
