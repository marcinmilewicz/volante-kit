import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, KIT_VERSION, loadProject } from '../lib/config.mjs';
import { sha256 } from '../lib/generate.mjs';
import { detectGates } from '../lib/init.mjs';

const cli = (...args) => spawnSync(process.execPath, [join(KIT_ROOT, 'bin', 'volante-kit.mjs'), ...args], { encoding: 'utf8' });

test('init detects the skills path, the rules file and the gates', () => {
  const repo = mkdtempSync(join(tmpdir(), 'vk-init-'));
  mkdirSync(join(repo, '.agents', 'skills'), { recursive: true });
  writeFileSync(join(repo, 'CLAUDE.md'), '# rules\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), '');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'vitest', typecheck: 'tsc', lint: 'eslint .', 'lint:fix': 'eslint . --fix', build: 'x' } }));
  const result = cli('init', repo);
  assert.equal(result.status, 0, result.stderr);
  const { config, errors } = loadProject(join(repo, '.volante-kit', 'config.json'));
  assert.deepEqual(errors, []);
  assert.equal(config.paths.skills, '.agents/skills');
  assert.equal(config.rules_file, 'CLAUDE.md');
  assert.equal(config.verify.mode, 'run');
  assert.deepEqual(config.verify.gates, [
    { name: 'typecheck', run: 'pnpm typecheck' },
    { name: 'lint', run: 'pnpm lint', fix: 'pnpm lint:fix' },
    { name: 'test', run: 'pnpm test' },
  ]);
  assert.match(result.stdout, /ln -s \.\.\/\.agents\/skills \.claude\/skills/);
  assert.equal(cli('init', repo).status, 2, 'init never overwrites an existing config');
});

test('check: a config change without sync is an error, a kit upgrade only a warning', () => {
  const repo = mkdtempSync(join(tmpdir(), 'vk-check-'));
  assert.equal(cli('init', repo).status, 0);
  assert.equal(cli('sync', repo).status, 0);
  assert.match(cli('check', repo).stdout, new RegExp(`OK volante-kit ${KIT_VERSION.replaceAll('.', '\\.')}`));

  const configPath = join(repo, '.volante-kit', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...config, queue: { ...config.queue, root: 'specs' } }));
  const changed = cli('check', repo);
  assert.equal(changed.status, 1);
  assert.match(changed.stdout, /config or addendum changed without sync/);

  assert.equal(cli('sync', repo).status, 0);
  const lockPath = join(repo, '.volante-kit', 'kit.lock');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const agent = '.claude/agents/spec-run.md';
  writeFileSync(join(repo, agent), 'written by an older kit');
  writeFileSync(lockPath, JSON.stringify({ ...lock, kit: '0.0.1', files: { ...lock.files, [agent]: sha256('written by an older kit') } }));
  const upgrade = cli('check', repo);
  assert.equal(upgrade.status, 0, upgrade.stdout);
  assert.match(upgrade.stdout, /WARN .*from volante-kit 0\.0\.1/);
  assert.equal(cli('check', repo, '--strict').status, 1);
});

test('migrate is a dry run without --write', () => {
  const repo = mkdtempSync(join(tmpdir(), 'vk-cli-migrate-'));
  mkdirSync(join(repo, '.volante-kit'));
  const configPath = join(repo, '.volante-kit', 'config.json');
  const original = JSON.stringify({ format: 1, queue: { root: 'q', example: 'a' }, commit: { example: 'x' } });
  writeFileSync(configPath, original);
  const dry = cli('migrate', repo);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /dry run/);
  assert.equal(readFileSync(configPath, 'utf8'), original);
  assert.equal(cli('migrate', repo, '--write').status, 0);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).format, 3);
});

test('init detects gates by technology', () => {
  const make = (files) => {
    const repo = mkdtempSync(join(tmpdir(), 'vk-stack-'));
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
    return detectGates(repo);
  };
  const names = (gates) => gates.map((g) => `${g.name}=${g.run}`);
  assert.deepEqual(names(make({ 'pyproject.toml': '[tool.ruff]\n[tool.mypy]\n[tool.pytest.ini_options]\n', 'uv.lock': '' })), [
    'typecheck=uv run mypy .',
    'lint=uv run ruff check .',
    'test=uv run pytest -q',
  ]);
  assert.deepEqual(names(make({ 'Cargo.toml': '' })), ['format=cargo fmt --check', 'lint=cargo clippy --all-targets -- -D warnings', 'test=cargo test']);
  assert.deepEqual(names(make({ 'go.mod': '' })).at(-1), 'test=go test ./...');
  assert.deepEqual(names(make({ 'package.json': '{"scripts":{"test":"jest"}}', 'nx.json': '{}', 'pnpm-lock.yaml': '' })), [
    'typecheck=pnpm exec nx affected -t typecheck --base=<base>',
    'lint=pnpm exec nx affected -t lint --base=<base>',
    'test=pnpm test',
  ]);
  assert.deepEqual(names(make({ 'package.json': '{"scripts":{"lint":"eslint ."}}', 'pyproject.toml': '[tool.ruff]\n' })), ['lint=npm run lint', 'lint-python=ruff check .']);
  assert.deepEqual(names(make({ Makefile: 'lint:\n\techo\ntest:\n\techo\n' })), ['lint=make lint', 'test=make test']);
  assert.deepEqual(names(make({ 'go.mod': '', '.gitleaks.toml': '' })).at(-1), 'secrets=gitleaks git --redact --no-banner --log-opts="<base>..HEAD"', 'secret scanning by a maintained tool');
});
