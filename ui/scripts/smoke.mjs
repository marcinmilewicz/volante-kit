// npm run smoke: the two npm packages as a user gets them, before they are published. Packs the kit (the root) and pkg/
// (npm run package builds it), installs both tarballs into an empty directory, and with those installed bins: init,
// sync, check and lint on a new git repo with a queue, then the dashboard - its app, the queue read through the kit's
// exports, and closing a user task (a commit of state.yaml); `service install --dry-run` and `remote add`. Everything
// happens in a temporary directory, with HOME pointing there too, so ~/.config, ~/.cache and ~/.claude of this machine
// are never read or written. --keep leaves the directory for a look.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const UI = resolve(import.meta.dirname, '..');
const KIT = resolve(UI, '..');
const PKG = join(UI, 'pkg');
const keep = process.argv.includes('--keep');
if (!existsSync(join(PKG, 'package.json'))) {
  console.error(`no ${PKG} - run \`npm run package\` first`);
  process.exit(2);
}

const TMP = mkdtempSync(join(tmpdir(), 'volante-kit-smoke-'));
const HOME = join(TMP, 'home');
const APP = join(TMP, 'app');
const REPO = join(TMP, 'repo');
for (const dir of [HOME, APP, REPO]) mkdirSync(dir);
const env = { ...process.env, HOME, XDG_CONFIG_HOME: join(HOME, '.config'), XDG_CACHE_HOME: join(HOME, '.cache'), XDG_DATA_HOME: join(HOME, '.local/share') };
delete env.SSH_CONNECTION;
delete env.SSH_CLIENT;
// npm keeps its real cache: HOME is temporary only for what runs from the packages.
const npmEnv = { ...env, npm_config_cache: execFileSync('npm', ['config', 'get', 'cache'], { encoding: 'utf8' }).trim() };

const run = (cmd, args, cwd, options = {}) => execFileSync(cmd, args, { cwd, env: options.env ?? env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let step = '';
const check = (ok, what) => {
  if (!ok) throw new Error(`${step}: ${what}`);
};

let server = null;
try {
  step = 'pack';
  const tarball = (dir) => join(TMP, JSON.parse(run('npm', ['pack', '--json', '--pack-destination', TMP, dir], KIT, { env: npmEnv }))[0].filename);
  const kitTgz = tarball('.');
  const uiTgz = tarball(`./${join('ui', 'pkg')}`);

  step = 'install';
  writeFileSync(join(APP, 'package.json'), '{"name": "smoke", "private": true}\n');
  run('npm', ['install', '--no-audit', '--no-fund', kitTgz, uiTgz], APP, { env: npmEnv });
  const bin = (name) => join(APP, 'node_modules', '.bin', name);

  step = 'volante-kit';
  const kitVersion = JSON.parse(readFileSync(join(KIT, 'package.json'), 'utf8')).version;
  check(run(bin('volante-kit'), ['--version'], REPO).trim() === kitVersion, `--version is not ${kitVersion}`);
  run('git', ['init', '-q', '.'], REPO);
  run('git', ['config', 'user.email', 'smoke@example.com'], REPO);
  run('git', ['config', 'user.name', 'smoke'], REPO);
  writeFileSync(join(REPO, 'package.json'), '{"name": "smoke-repo", "private": true, "scripts": {"test": "node --test"}}\n');
  run(bin('volante-kit'), ['init'], REPO);
  check(/wrote \d+ files/.test(run(bin('volante-kit'), ['sync'], REPO)), 'sync wrote nothing');
  const queue = join(REPO, 'docs', 'specs', 'demo');
  mkdirSync(queue, { recursive: true });
  writeFileSync(join(queue, '01-demo.md'), '# 01 - Demo\n\n## Goal\nA demo queue.\n\n## Tasks\n\n### T01-01 Hello\nPrint hello.\n');
  writeFileSync(
    join(queue, 'state.yaml'),
    `format: 3
tasks:
  - id: T01-01
    title: Hello
    spec: 01-demo.md
    depends_on: []
    status: todo
  - id: T01-01a
    kind: check
    title: Look at it
    depends_on: []
    status: waiting
    done_when:
      - "It looks fine."
`,
  );
  run('git', ['add', '-A'], REPO);
  run('git', ['commit', '-qm', 'init'], REPO);
  check(run(bin('volante-kit'), ['check'], REPO).startsWith('OK'), 'check is not OK');
  check(/0 with errors/.test(run(bin('volante-kit'), ['lint'], REPO)), 'lint found errors');

  step = 'volante-kit-ui service and remote';
  const dry = run(bin('volante-kit-ui'), ['service', 'install', '--dry-run'], REPO);
  check(/ExecStart=|<key>ProgramArguments<\/key>/.test(dry) && dry.includes(join('node_modules', 'volante-kit-ui', 'bin')), `service install --dry-run:\n${dry}`);
  run(bin('volante-kit-ui'), ['remote', 'add', 'other', 'http://127.0.0.1:9'], REPO);
  const uiJson = join(HOME, '.config', 'volante-kit', 'ui.json');
  check(JSON.parse(readFileSync(uiJson, 'utf8')).remotes?.[0]?.name === 'other', 'remote add wrote no ui.json');
  rmSync(uiJson);

  step = 'volante-kit-ui';
  const port = await new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
  server = spawn(bin('volante-kit-ui'), ['--no-config', '--new', '--no-notify', '--port', String(port)], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', (d) => (output += d));
  server.stderr.on('data', (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  const get = async (path) => {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(5000) });
    return { status: res.status, text: await res.text() };
  };
  let workspace = null;
  for (let i = 0; i < 50 && !workspace; i++) {
    await new Promise((r) => setTimeout(r, 200));
    check(server.exitCode === null, `the server exited:\n${output}`);
    const answer = await get('/api/workspace').catch(() => null);
    const body = answer?.status === 200 ? JSON.parse(answer.text) : null;
    if (body?.summaries?.[0]?.state === 'ready') workspace = body;
  }
  check(workspace, `no ready project on /api/workspace after 10 s:\n${output}`);
  const totals = workspace.summaries[0].totals;
  check(totals.queues === 1 && totals.total === 2 && totals.ready === 1 && totals.waiting === 1, `totals ${JSON.stringify(totals)}`);
  const page = await get('/');
  check(page.status === 200 && page.text.toLowerCase().startsWith('<!doctype html'), 'the app is not served');
  const id = workspace.summaries[0].id;
  const snapshot = JSON.parse((await get(`/api/p/${id}/snapshot`)).text);
  check(snapshot.queues?.[0]?.tasks?.length === 2, 'the snapshot has no tasks');
  const { token } = JSON.parse((await get('/api/session')).text);
  const closed = await fetch(`${base}/api/p/${id}/queues/demo/tasks/T01-01a/done`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vk-token': token, origin: `http://localhost:${port}` },
    body: JSON.stringify({ outcome: 'Looked fine.' }),
    signal: AbortSignal.timeout(30_000),
  });
  check(closed.ok, `closing a task: ${closed.status} ${await closed.text()}`);
  check(/T01-01a done/.test(run('git', ['log', '-1', '--format=%s'], REPO)), 'closing a task made no commit');
  check(/status: done/.test(readFileSync(join(queue, 'state.yaml'), 'utf8')), 'state.yaml was not changed');

  const uiVersion = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version;
  console.log(`smoke OK: volante-kit ${kitVersion} and volante-kit-ui ${uiVersion} from their tarballs (node ${process.version})`);
} catch (error) {
  console.error(`smoke FAILED - ${error.message}${error.stderr ? `\n${error.stderr}` : ''}`);
  process.exitCode = 1;
} finally {
  if (server && server.exitCode === null) {
    const exited = new Promise((done) => server.once('exit', done));
    server.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  }
  if (keep || process.exitCode) console.log(`  left in ${TMP}`);
  else rmSync(TMP, { recursive: true, force: true });
}
