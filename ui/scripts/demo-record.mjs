// npm run demo (step 1): records the data of the dashboard demo on the website into demo/fixture.json.
//
// It makes three sample repos (my-app, api, mobile) with queues, specs and real task commits in a temp directory,
// generates their skills with this checkout's kit, runs the real server over them and records what the dashboard
// receives: the event stream (workspace, summaries, waiting, snapshots, log) and the GET answers it asks for (specs,
// commits). The demo build (src/demo.ts) replays that in the browser. HOME and the XDG directories point into the temp
// directory, so nothing of this machine (transcripts, ui.json, other dashboards) gets in; its paths are replaced by
// /home/you/dev.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const UI = resolve(import.meta.dirname, '..');
const KIT = resolve(UI, '..');
const BASE = mkdtempSync(join(tmpdir(), 'vk-demo-'));
const DEV = join(BASE, 'dev');
const HOME = join(BASE, 'home');
const PORT = 4390 + Math.floor(Math.random() * 400);
const day = 86400000;
const t0 = Date.now() - 9 * day;

const env = {
  ...process.env,
  HOME,
  XDG_CONFIG_HOME: join(HOME, '.config'),
  XDG_CACHE_HOME: join(HOME, '.cache'),
  XDG_DATA_HOME: join(HOME, '.local', 'share'),
  TMPDIR: join(BASE, 'tmp'),
  GIT_AUTHOR_NAME: 'Demo',
  GIT_AUTHOR_EMAIL: 'demo@example.com',
  GIT_COMMITTER_NAME: 'Demo',
  GIT_COMMITTER_EMAIL: 'demo@example.com',
};
for (const d of [HOME, env.TMPDIR]) mkdirSync(d, { recursive: true });

// ---- the sample projects: queues, their specs and tasks (d done, t todo, w waiting, b blocked)
const PROJECTS = [
  {
    id: 'my-app', branch: 'main', area: 'web',
    queues: [
      {
        name: 'auth', gates: 'green',
        specs: { '01-login.md': 'Login', '02-reset.md': 'Password reset and lockout' },
        tasks: [
          ['T01-01', 'Login form', '01-login.md', 'd'],
          ['T01-02', 'Session cookie', '01-login.md', 'd', ['T01-01']],
          ['T01-03', 'Rate limiting on login', '01-login.md', 'd', ['T01-02']],
          ['T01-01a', 'The form on a phone', '01-login.md', 'w', [], { kind: 'check', note: 'Look at it on a phone before the next batch.', done_when: ['On an iPhone: the form fits the screen.', 'The keyboard does not cover the sign-in button.'] }],
          ['T02-01', 'Password reset mail', '02-reset.md', 'd'],
          ['T02-02', 'Reset link expiry', '02-reset.md', 't', ['T02-01']],
          ['T02-03', 'Lock after five failed tries', '02-reset.md', 't', ['T01-03']],
          ['T02-03a', 'How long the lock lasts', '02-reset.md', 'w', [], { kind: 'decision', note: 'Options: 15 minutes / 1 hour / until a reset. Recommendation: 15 minutes.' }],
          ['T02-04', 'Audit log entry', '02-reset.md', 't', ['T02-02']],
        ],
      },
      {
        name: 'billing', gates: null,
        specs: { '01-plans.md': 'Plans and checkout' },
        tasks: [
          ['T01-01', 'Plans table', '01-plans.md', 'd'],
          ['T01-02', 'Stripe checkout', '01-plans.md', 'd', ['T01-01']],
          ['T01-02a', 'Create the production webhook secret', '01-plans.md', 'w', [], { kind: 'action', note: 'In the Stripe dashboard: a webhook for /api/stripe, then put its secret into the production env.' }],
          ['T01-03', 'Invoices page', '01-plans.md', 't', ['T01-02']],
          ['T01-04', 'Proration on upgrade', '01-plans.md', 't', ['T01-03']],
        ],
      },
    ],
  },
  {
    id: 'api', branch: 'main', area: 'server',
    queues: [
      {
        name: 'public-api', gates: 'red',
        specs: { '01-v2.md': 'Public API v2' },
        tasks: [
          ['T01-01', 'Pagination', '01-v2.md', 'd'],
          ['T01-02', 'Rate limits', '01-v2.md', 'd', ['T01-01']],
          ['T01-02f', 'Make the test gate green after T01-02', '01-v2.md', 't', [], { kind: 'fix', gates: ['test'], scope: 'The test gate (`npm test`) failed after T01-02: `limits.test.ts` expects 429, the route answers 503.', done_when: ['the test gate passes: `npm test`'] }],
          ['T01-03', 'Token lifetime', '01-v2.md', 'w', [], { kind: 'decision', note: 'Options: 7 / 30 days. Recommendation: 30, with refresh tokens.' }],
          ['T01-04', 'OpenAPI schema', '01-v2.md', 't', ['T01-02f']],
          ['T01-05', 'Error codes', '01-v2.md', 't', ['T01-04']],
        ],
      },
    ],
  },
  {
    id: 'mobile', branch: 'spec/mobile', area: 'app',
    queues: [
      {
        name: 'mobile', gates: 'green',
        specs: { '01-shell.md': 'App shell', '02-offline.md': 'Offline' },
        tasks: [
          ['T01-01', 'Tab bar', '01-shell.md', 'd'],
          ['T01-02', 'Pull to refresh', '01-shell.md', 'd', ['T01-01']],
          ['T01-03', 'Push notifications', '01-shell.md', 'b', ['T01-01'], { note: 'The APNs key is not in the CI secrets yet; the build cannot sign the notification extension.' }],
          ['T02-01', 'Offline cache', '02-offline.md', 'd'],
          ['T02-02', 'Sync when back online', '02-offline.md', 't', ['T02-01']],
          ['T02-02a', 'Pair on the conflict screen', '02-offline.md', 'w', [], { kind: 'session', note: 'Work out with the agent what the user sees when the same item changed on two devices.' }],
        ],
      },
    ],
  },
];

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
let clock = t0;
const commitAt = (cwd, message) => {
  clock += 37 * 60000 + Math.floor(Math.random() * 50 * 60000);
  const date = new Date(clock).toISOString();
  execFileSync('git', ['commit', '-q', '-m', message], { cwd, env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return git(cwd, 'rev-parse', 'HEAD');
};
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const q = (s) => JSON.stringify(s);

function makeRepo(p) {
  const root = join(DEV, p.id);
  mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'README.md', `# ${p.id}\n\nA sample project of the volante-kit demo.\n`);
  write(root, 'package.json', JSON.stringify({ name: p.id, private: true, scripts: { typecheck: 'tsc --noEmit', test: 'node --test' } }, null, 2) + '\n');
  write(root, '.volante-kit/config.json', JSON.stringify({
    format: 3,
    queue: { root: 'docs/specs', example: p.queues[0].name },
    commit: { example: `feat(<area>): ... (<id>)` },
    verify: { mode: 'run', gates: [{ name: 'typecheck', run: 'npm run typecheck' }, { name: 'test', run: 'npm test' }] },
  }, null, 2) + '\n');
  execFileSync(process.execPath, [join(KIT, 'bin', 'volante-kit.mjs'), 'sync', root], { env, stdio: 'ignore' });
  git(root, 'add', '-A');
  commitAt(root, 'chore(volante-kit): add the kit');
  if (p.branch !== 'main') git(root, 'checkout', '-q', '-b', p.branch);

  for (const queue of p.queues) {
    const dir = join(root, 'docs/specs', queue.name);
    for (const [file, title] of Object.entries(queue.specs)) {
      // A task with an inline scope (a fix) has no ### section: it is defined in state.yaml only.
      const own = queue.tasks.filter((t) => t[2] === file && !t[5]?.scope);
      write(dir, file, `# ${title}\n\n## 1. Goal\n\n${title} for ${p.id}, in small tasks an agent can finish in one context.\n\n## 2. Map\n\n- \`src/${queue.name}/\` - the code of this queue\n- \`test/${queue.name}/\` - its tests\n\n## 3. Shared rules\n\n- Every task adds a test next to the code it changes.\n\n## 4. Recorded decisions\n\n- None yet.\n\n## 5. Tasks\n\n` +
        own.map(([id, t, , , deps = [], extra = {}]) => `### ${id} ${t}\n\nDepends on: ${deps.length ? deps.join(', ') : '-'}\nRead: \`src/${queue.name}/${slug(t)}.ts\` - where it goes\nScope: ${extra.scope ?? `${t} - the smallest change that does it, with a test.`}\nDone when:\n\n- ${extra.done_when?.[0] ?? 'the new test passes and the old ones still do'}\n`).join('\n') +
        `\n## 6. Completion criteria\n\n- Every task done; the gates green.\n`);
    }
    git(root, 'add', '-A');
    commitAt(root, `docs(${queue.name}): plan the queue`);
    const hashes = {};
    for (const [id, title, , st] of queue.tasks) {
      if (st !== 'd') continue;
      write(root, `src/${queue.name}/${slug(title)}.ts`, `// ${title} (${id})\nexport function ${slug(title).replace(/-./g, (m) => m[1].toUpperCase())}() {\n  return true;\n}\n`);
      write(root, `test/${queue.name}/${slug(title)}.test.ts`, `import { test } from 'node:test';\ntest('${title.toLowerCase()}', () => {});\n`);
      git(root, 'add', '-A');
      hashes[id] = commitAt(root, `feat(${queue.name}): ${title.toLowerCase()} (${id})`);
    }
    const last = Object.values(hashes).at(-1);
    const verification = queue.gates === 'green'
      ? `verification:\n  status: green\n  commit: ${last.slice(0, 9)}\n  date: ${new Date(clock).toISOString().slice(0, 10)}\n`
      : queue.gates === 'red'
        ? `verification:\n  status: red\n  commit: ${last.slice(0, 9)}\n  date: ${new Date(clock).toISOString().slice(0, 10)}\n  failed: [test]\n  since: ${Object.values(hashes)[0].slice(0, 9)}\n`
        : '';
    const entry = ([id, title, spec, st, deps = [], extra = {}]) => {
      const lines = [`  - id: ${id}`, `    title: ${q(title)}`];
      if (extra.kind) lines.push(`    kind: ${extra.kind}`);
      lines.push(`    spec: ${spec}`, `    depends_on: [${deps.join(', ')}]`);
      lines.push(`    status: ${{ d: 'done', t: 'todo', w: 'waiting', b: 'blocked' }[st]}`);
      if (st !== 't') lines.push(`    date: ${new Date(clock - 2 * day).toISOString().slice(0, 10)}`);
      if (hashes[id]) lines.push(`    commit: ${hashes[id].slice(0, 9)}`);
      if (extra.gates) lines.push(`    gates: [${extra.gates.join(', ')}]`);
      if (extra.scope) lines.push(`    scope: ${q(extra.scope)}`);
      if (extra.done_when) lines.push('    done_when:', ...extra.done_when.map((d) => `      - ${q(d)}`));
      if (extra.note) lines.push(`    note: ${q(extra.note)}`);
      return lines.join('\n');
    };
    write(dir, 'state.yaml', `# Task state - ${queue.name}\nformat: 3\n${verification}tasks:\n${queue.tasks.map(entry).join('\n')}\n`);
    git(root, 'add', '-A');
    commitAt(root, `docs(${queue.name}): commit hashes in state.yaml`);
  }
  return root;
}

function write(dir, file, text) {
  const path = join(dir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// ---- record what the dashboard gets
const roots = PROJECTS.map(makeRepo);
const server = spawn(process.execPath, [join(UI, 'bin', 'volante-kit-ui.mjs'), ...roots, '--no-config', '--new', '--port', String(PORT), '--read-only', '--no-notify'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverOut = '';
server.stdout.on('data', (d) => (serverOut += d));
server.stderr.on('data', (d) => (serverOut += d));
const base = `http://127.0.0.1:${PORT}`;

async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/session`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`the server did not start:\n${serverOut}`);
}

/** The event stream with a project in focus, until its snapshot came and things settled. */
async function stream(focus) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/events?focus=${encodeURIComponent(focus)}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  const messages = [];
  let buf = '', settledAt = Infinity;
  const until = Date.now() + 20000;
  const decoder = new TextDecoder();
  while (Date.now() < until && Date.now() < settledAt) {
    const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ timeout: true }), 300))]);
    if (chunk.value) buf += decoder.decode(chunk.value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data) continue;
      const m = JSON.parse(data);
      messages.push(m);
      const ready = messages.some((x) => x.type === 'snapshot') && PROJECTS.every((p) => messages.some((x) => x.type === 'summary' && x.summary.id === p.id && x.summary.state === 'ready'));
      if (ready && settledAt === Infinity) settledAt = Date.now() + 1500;
    }
    if (chunk.done) break;
  }
  ctrl.abort();
  return messages;
}

try {
  await waitUp();
  const fixture = { recordedAt: Date.now(), hello: null, summaries: {}, waiting: {}, snapshots: {}, log: [], get: {} };
  for (const p of PROJECTS) {
    const messages = await stream(p.id);
    for (const m of messages) {
      if (m.type === 'hello') fixture.hello = m.workspace;
      if (m.type === 'summary') fixture.summaries[m.summary.id] = m.summary;
      if (m.type === 'waiting') fixture.waiting[m.project] = m.items;
      if (m.type === 'snapshot') fixture.snapshots[m.project] = m.snapshot;
      if (m.type === 'log') for (const e of m.events) if (!fixture.log.some((x) => x.seq === e.seq)) fixture.log.push(e);
    }
    const snap = fixture.snapshots[p.id];
    if (!snap) throw new Error(`no snapshot of ${p.id}`);
    const get = (fixture.get[p.id] = {});
    const ask = async (path) => {
      const r = await fetch(`${base}/api/p/${encodeURIComponent(p.id)}/${path}`);
      if (r.ok) get[path] = await r.json();
    };
    for (const queue of snap.queues) for (const file of queue.specs) await ask(`spec?queue=${encodeURIComponent(queue.name)}&file=${encodeURIComponent(file)}`);
    // Full hashes only: the demo answers a short one by its prefix. The first commit adds the whole kit - its patch is cut.
    for (const c of snap.commits) await ask(`commit?hash=${encodeURIComponent(c.hash)}`);
    for (const [path, body] of Object.entries(get)) {
      if (path.startsWith('commit?') && typeof body.patch === 'string' && body.patch.length > 6000) {
        body.patch = body.patch.slice(0, body.patch.lastIndexOf('\n', 6000));
        body.truncated = true;
      }
    }
  }
  fixture.log.sort((a, b) => a.seq - b.seq);
  // This machine's temp paths become a generic home.
  const json = JSON.stringify(fixture).split(DEV).join('/home/you/dev').split(BASE).join('/home/you');
  const out = join(UI, 'demo', 'fixture.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, json + '\n');
  console.log(`demo fixture: ${PROJECTS.length} projects, ${fixture.log.length} log events, ${Object.values(fixture.get).reduce((n, g) => n + Object.keys(g).length, 0)} answers -> ${out} (${Math.round(json.length / 1024)} kB)`);
} finally {
  server.kill();
  rmSync(BASE, { recursive: true, force: true });
}
