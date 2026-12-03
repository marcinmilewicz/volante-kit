// `volante-kit init`: a starting .volante-kit/ for a repo, with values detected from the repo where that is safe.
// Everything it writes is ordinary config - the user reviews it before the first sync.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ADDENDUM_FILE, ADDENDUM_MAX_LINES, ADDENDUM_SECTIONS, FORMAT } from './config.mjs';

function packageManager(has) {
  if (has('pnpm-lock.yaml')) return 'pnpm';
  if (has('yarn.lock')) return 'yarn';
  if (has('bun.lock') || has('bun.lockb')) return 'bun';
  return 'npm';
}

function readText(repo, file) {
  try {
    return readFileSync(join(repo, file), 'utf8');
  } catch {
    return '';
  }
}

/** Node: package.json scripts (typecheck, lint, test), tsc, and nx affected for what the scripts do not cover. */
function nodeGates(repo, has) {
  if (!has('package.json')) return [];
  let scripts;
  try {
    scripts = JSON.parse(readText(repo, 'package.json')).scripts ?? {};
  } catch {
    return [];
  }
  const pm = packageManager(has);
  const run = (name) => {
    if (pm === 'npm') return name === 'test' ? 'npm test' : `npm run ${name}`;
    return pm === 'bun' ? `bun run ${name}` : `${pm} ${name}`;
  };
  const exec = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' }[pm];
  const script = (...names) => names.find((name) => typeof scripts[name] === 'string');
  const gates = [];
  const typecheck = script('typecheck', 'type-check', 'tsc');
  if (typecheck) gates.push({ name: 'typecheck', run: run(typecheck) });
  else if (has('tsconfig.json') && !has('nx.json')) gates.push({ name: 'typecheck', run: `${exec} tsc --noEmit` });
  const lint = script('lint');
  if (lint) {
    const fix = script('lint:fix', 'lint-fix');
    gates.push({ name: 'lint', run: run(lint), ...(fix ? { fix: run(fix) } : {}) });
  }
  const test = script('test');
  if (test) gates.push({ name: 'test', run: run(test) });
  if (has('nx.json')) {
    // Without <base>, nx affected compares with its defaultBase - on the branch you work on, that can be nothing.
    for (const target of ['typecheck', 'lint', 'test']) {
      if (!gates.some((g) => g.name === target)) gates.push({ name: target, run: `${exec} nx affected -t ${target} --base=<base>` });
    }
  }
  const order = ['typecheck', 'lint', 'test'];
  return gates.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
}

function pythonGates(repo, has) {
  const pyproject = readText(repo, 'pyproject.toml');
  if (!pyproject && !has('setup.cfg') && !has('requirements.txt') && !has('setup.py')) return [];
  const prefix = has('uv.lock') ? 'uv run ' : has('poetry.lock') ? 'poetry run ' : '';
  const tool = (name) => pyproject.includes(`[tool.${name}`);
  const gates = [];
  if (tool('mypy') || has('mypy.ini')) gates.push({ name: 'typecheck', run: `${prefix}mypy .` });
  else if (tool('pyright') || has('pyrightconfig.json')) gates.push({ name: 'typecheck', run: `${prefix}pyright` });
  if (tool('ruff') || has('ruff.toml') || has('.ruff.toml')) gates.push({ name: 'lint', run: `${prefix}ruff check .`, fix: `${prefix}ruff check --fix .` });
  if (tool('pytest') || has('pytest.ini') || has('conftest.py') || has('tests')) gates.push({ name: 'test', run: `${prefix}pytest -q` });
  return gates;
}

function rustGates(has) {
  if (!has('Cargo.toml')) return [];
  return [
    { name: 'format', run: 'cargo fmt --check', fix: 'cargo fmt' },
    { name: 'lint', run: 'cargo clippy --all-targets -- -D warnings' },
    { name: 'test', run: 'cargo test' },
  ];
}

function goGates(has) {
  if (!has('go.mod')) return [];
  return [
    { name: 'format', run: 'test -z "$(gofmt -l .)"', fix: 'gofmt -w .' },
    { name: 'lint', run: 'go vet ./...' },
    { name: 'test', run: 'go test ./...' },
  ];
}

function makeGates(repo) {
  const makefile = readText(repo, 'Makefile');
  return ['typecheck', 'lint', 'test']
    .filter((target) => new RegExp(`^${target}:`, 'm').test(makefile))
    .map((target) => ({ name: target, run: `make ${target}` }));
}

/**
 * The repo's gates by technology: Node (package.json scripts, tsc, nx affected), Python (mypy/pyright, ruff,
 * pytest), Rust (fmt, clippy, test), Go (gofmt, vet, test); a Makefile only when nothing else is found; gitleaks
 * when the repo has its config. A second stack with the same gate name gets a suffix (lint-python).
 */
export function detectGates(repo) {
  const has = (file) => existsSync(join(repo, file));
  const stacks = [
    ['node', nodeGates(repo, has)],
    ['python', pythonGates(repo, has)],
    ['rust', rustGates(has)],
    ['go', goGates(has)],
  ].filter(([, gates]) => gates.length);
  const taken = new Set();
  const gates = stacks.length
    ? stacks.flatMap(([stack, list]) =>
        list.map((gate) => {
          const name = taken.has(gate.name) ? `${gate.name}-${stack}` : gate.name;
          taken.add(name);
          return { ...gate, name };
        }),
      )
    : makeGates(repo);
  // Secret scanning is a maintained tool's job, not the kit's: with a gitleaks config in the repo, a gate checks the
  // commits of the run (--redact keeps the findings out of the output).
  if (has('.gitleaks.toml') || has('.gitleaksignore')) gates.push({ name: 'secrets', run: 'gitleaks git --redact --no-banner --log-opts="<base>..HEAD"' });
  return gates;
}

export function initFiles(repo) {
  const has = (file) => existsSync(join(repo, file));
  const config = {
    format: FORMAT,
    rules_file: has('AGENTS.md') || !has('CLAUDE.md') ? 'AGENTS.md' : 'CLAUDE.md',
    language: { content: 'English' },
    queue: { root: 'docs/specs', unit: 'queue', example: 'first-feature', committed: true, cross_deps: false },
    paths: { skills: has('.agents/skills') ? '.agents/skills' : '.claude/skills', agents: '.claude/agents' },
    branch: { mode: 'current' },
    commit: { example: 'feat(<area>): ... (<id>)', coauthor: false },
    verify: { mode: 'run', gates: detectGates(repo) },
    runner: { model: 'opus' },
  };
  const sections = Object.keys(ADDENDUM_SECTIONS).map((name) => `## ${name}`).join(', ');
  const addendum =
    `# ${basename(repo)} - volante-kit addendum\n\n` +
    `<!-- Optional. Allowed sections: ${sections} (at most ${ADDENDUM_MAX_LINES} lines each). Their text is appended to the core skills. Delete this file if you do not need it. -->\n`;
  return [
    { path: '.volante-kit/config.json', content: `${JSON.stringify(config, null, 2)}\n` },
    { path: `.volante-kit/${ADDENDUM_FILE}`, content: addendum },
  ];
}
