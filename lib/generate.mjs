import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { KIT_ROOT, KIT_VERSION } from './config.mjs';
import { buildContext, gatesFile } from './context.mjs';
import { render } from './template.mjs';

export const LOCK_PATH = '.volante-kit/kit.lock';
export const SKILLS = ['spec-prep', 'spec-batch', 'spec-run', 'commit'];

/**
 * Real path of a file inside the repo, or null. The lock, the config and the repo tree may be edited by hand or
 * maliciously, so sync never writes, reads or deletes outside the repo:
 * - a relative path without `..`,
 * - the file itself is not a symlink (writing through it would hit its target),
 * - the nearest existing ancestor, after realpath, lies inside the repo's realpath. Symlinks INSIDE the repo
 *   (e.g. `.claude/skills -> ../.agents/skills`) are allowed, a symlinked directory pointing outside is not.
 */
export function safeTarget(repo, path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.split(/[\\/]/).includes('..')) return null;
  let root;
  try {
    root = realpathSync(repo);
  } catch {
    return null;
  }
  const lexical = resolve(root, path);
  if (!lexical.startsWith(root + sep)) return null;
  try {
    if (lstatSync(lexical, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    const missing = [];
    let probe = lexical;
    while (!lstatSync(probe, { throwIfNoEntry: false })) {
      missing.unshift(basename(probe));
      probe = dirname(probe);
    }
    const real = join(realpathSync(probe), ...missing);
    return real.startsWith(root + sep) ? real : null;
  } catch {
    return null; // dangling symlink, or a file where a directory is expected along the way
  }
}

export function insideRepo(repo, path) {
  return safeTarget(repo, path) !== null;
}

// What the core produces in a repo. `*.tmpl` sources go through lib/template.mjs (the extension tells a template
// from a finished file); `copy` = a file copied 1:1 (code that does not go through templates); `json` = a data file
// computed from the config (read by the copied scripts, so they never parse the project config themselves).
const MANIFEST = [
  { src: 'skills/spec-prep/SKILL.md.tmpl', dest: (p) => `${p.skills}/spec-prep/SKILL.md` },
  { src: 'skills/spec-prep/templates/spec.md.tmpl', dest: (p) => `${p.skills}/spec-prep/templates/spec.md` },
  { src: 'skills/spec-prep/templates/state.yaml.tmpl', dest: (p) => `${p.skills}/spec-prep/templates/state.yaml` },
  { src: 'skills/spec-prep/queue.mjs', dest: (p) => `${p.skills}/spec-prep/queue.mjs`, copy: true },
  { src: 'skills/spec-prep/gates.mjs', dest: (p) => `${p.skills}/spec-prep/gates.mjs`, copy: true },
  { json: gatesFile, dest: (p) => `${p.skills}/spec-prep/gates.json` },
  { src: 'skills/spec-batch/SKILL.md.tmpl', dest: (p) => `${p.skills}/spec-batch/SKILL.md` },
  { src: 'skills/spec-batch/references/review.md.tmpl', dest: (p) => `${p.skills}/spec-batch/references/review.md` },
  { src: 'skills/spec-run/SKILL.md.tmpl', dest: (p) => `${p.skills}/spec-run/SKILL.md` },
  { src: 'skills/spec-run/spec-run-loop.sh.tmpl', dest: (p) => `${p.skills}/spec-run/spec-run-loop.sh`, mode: 0o755 },
  { src: 'agents/spec-run.md.tmpl', dest: (p) => `${p.agents}/spec-run.md` },
  { src: 'skills/commit/SKILL.md.tmpl', dest: (p) => `${p.skills}/commit/SKILL.md` },
];

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** Renders one core template with a project's context (used by migrate for queue preambles). */
export function renderCore(src, config, addendum) {
  const source = readFileSync(join(KIT_ROOT, 'core', src), 'utf8');
  return render(source, buildContext(config, addendum, KIT_VERSION), `core/${src}`);
}

/** Every project file as { path in repo, content }, touching the disk only to read the core. */
/** The body of a rendered SKILL.md: without its frontmatter and the generated-file notice. */
export function skillBody(text) {
  return text.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/^\s*<!--[^\n]*-->\n/, '').trim();
}

export function generate(config, addendum) {
  const base = buildContext(config, addendum, KIT_VERSION);
  // The spec-run subagent carries the skill in its own instructions, so a dispatched run does not spend a turn
  // reading SKILL.md. The text is the same render as the skill file, so the two never differ.
  const runSkill = render(readFileSync(join(KIT_ROOT, 'core/skills/spec-run/SKILL.md.tmpl'), 'utf8'), base, 'core/skills/spec-run/SKILL.md.tmpl');
  const context = { ...base, spec_run: { skill: skillBody(runSkill) } };
  return MANIFEST.map((entry) => {
    if (entry.json) return { path: entry.dest(config.paths), content: `${JSON.stringify(entry.json(config, KIT_VERSION), null, 2)}\n` };
    const source = readFileSync(join(KIT_ROOT, 'core', entry.src), 'utf8');
    const content = entry.copy ? source : render(source, context, `core/${entry.src}`);
    return { path: entry.dest(config.paths), content, mode: entry.mode };
  });
}

export function readLock(repo) {
  const path = safeTarget(repo, LOCK_PATH);
  if (!path) throw new Error(`${LOCK_PATH}: path leads outside the repo (symlink) - refusing`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/**
 * Files someone changed by hand since the last sync (hash on disk != hash in the lock).
 * Returns a list of descriptions; empty = copies untouched.
 */
export function manualEdits(repo, lock) {
  return Object.entries(lock.files).flatMap(([path, hash]) => {
    const full = safeTarget(repo, path);
    if (!full) return [`${path}: path in the lock is outside the repo`];
    if (!existsSync(full)) return [`${path}: missing`];
    return sha256(readFileSync(full, 'utf8')) === hash ? [] : [`${path}: edited by hand`];
  });
}

/**
 * Writes generated files. Without `adopt` it refuses to overwrite a file that is not in the lock (someone else's
 * skill with the same name) and a file edited by hand - sync must never silently lose such a change.
 * Paths outside the repo (from the lock or the config) stop sync even with `adopt`.
 */
export function writeFiles(repo, files, { adopt = false } = {}) {
  const lock = readLock(repo);
  const known = lock?.files ?? {};
  const outside = [...Object.keys(known), ...files.map((f) => f.path), LOCK_PATH].filter((path) => !insideRepo(repo, path));
  if (outside.length) {
    return { written: [], removed: [], problems: outside.map((path) => `${path}: path outside the repo - refusing`) };
  }
  const edited = lock ? manualEdits(repo, lock).filter((line) => !line.endsWith(': missing')) : [];
  const target = (path) => safeTarget(repo, path);
  const foreign = files.filter((f) => !known[f.path] && existsSync(target(f.path))).map((f) => f.path);
  const problems = [...edited, ...foreign.map((path) => `${path}: exists and does not come from volante-kit`)];
  if (problems.length && !adopt) return { written: [], removed: [], problems };

  // Deletes only copies that are no longer produced and are untouched (hash as in the lock); an edited one stays.
  const produced = new Set(files.map((f) => f.path));
  const removed = Object.entries(known)
    .filter(([path]) => !produced.has(path) && existsSync(target(path)))
    .filter(([path, hash]) => sha256(readFileSync(target(path), 'utf8')) === hash)
    .map(([path]) => path);
  for (const path of removed) rmSync(target(path));
  for (const file of files) {
    const full = target(file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.content);
    if (file.mode) chmodSync(full, file.mode);
  }
  const nextLock = {
    kit: KIT_VERSION,
    note: 'Generated by volante-kit sync - do not edit by hand.',
    files: Object.fromEntries(files.map((f) => [f.path, sha256(f.content)])),
  };
  const lockPath = target(LOCK_PATH);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify(nextLock, null, 2)}\n`);
  return { written: files.map((f) => f.path), removed, problems };
}
