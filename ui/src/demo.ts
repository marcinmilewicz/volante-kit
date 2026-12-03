// The dashboard demo of the website (`npm run demo`, vite --mode demo): the real app over recorded sample data.
//
// demo/fixture.json is what the real server sent for three sample repos (scripts/demo-record.mjs). Here it replaces
// the server: EventSource and fetch of /api/* are answered from it, its times are moved to now, and an agent works on
// one task - its steps arrive in the live log every few seconds - so the demo looks like a dashboard in use.
// Nothing here is in the normal build: main.tsx imports this module only when import.meta.env.MODE is 'demo'.
import type { AgentSession, AttentionItem, LogEvent, ProjectSummary, ServerMessage, Snapshot, Task, WaitingItem, WorkspaceInfo } from '../shared/types.ts';
import raw from '../demo/fixture.json';

interface Fixture {
  recordedAt: number;
  hello: WorkspaceInfo;
  summaries: Record<string, ProjectSummary>;
  waiting: Record<string, WaitingItem[]>;
  snapshots: Record<string, Snapshot>;
  log: LogEvent[];
  get: Record<string, Record<string, unknown>>;
}

// ---- the recording, moved to now
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
function shifted<T>(value: T, delta: number): T {
  if (typeof value === 'string') {
    if (ISO.test(value)) return new Date(Date.parse(value) + delta).toISOString() as T;
    if (DAY.test(value)) return new Date(Date.parse(`${value}T12:00:00Z`) + delta).toISOString().slice(0, 10) as T;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => shifted(v, delta)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shifted(v, delta)])) as T;
  return value;
}
const fx = shifted(raw as unknown as Fixture, Date.now() - (raw as unknown as Fixture).recordedAt);

// ---- an agent at work: a spec-batch session and its spec-run subagent on my-app/auth T02-02
const RUN = { project: 'my-app', queue: 'auth', task: 'T02-02' };
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const started = iso(4 * 60_000 + 12_000);
const sessions: AgentSession[] = [
  { id: 'demo-batch', agent: 'claude', role: 'main', parent: null, description: null, title: 'spec-batch auth 8', updated: iso(5_000), active: true, task: null, queue: 'auth', lastAction: 'Agent: spec-run auth T02-02', model: 'claude-opus' },
  { id: 'demo-run', agent: 'claude', role: 'subagent', parent: 'demo-batch', description: 'T02-02 Reset link expiry', title: null, updated: iso(3_000), active: true, task: RUN.task, queue: RUN.queue, lastAction: 'Edit src/auth/reset-link-expiry.ts', model: 'claude-opus' },
];
function markRunning(task: Task) {
  task.state = 'running';
  task.timing = { source: 'agent', seconds: 0, finishedSeconds: 0, runningSince: started, runs: [{ start: started, end: iso(0), active: true }] };
}
{
  const snap = fx.snapshots[RUN.project]!;
  const queue = snap.queues.find((q) => q.name === RUN.queue)!;
  const task = queue.tasks.find((t) => t.id === RUN.task)!;
  markRunning(task);
  queue.counts.ready -= 1;
  queue.counts.running += 1;
  snap.sessions = sessions;
  const summary = fx.summaries[RUN.project]!;
  summary.sessions = sessions;
  summary.totals.ready -= 1;
  summary.totals.running += 1;
  summary.running = [{ queue: RUN.queue, task }];
}

// ---- what the agents did before: each done task's run, its queue change and its commit
const log: LogEvent[] = [];
const push = (e: Omit<LogEvent, 'seq'>) => log.push({ ...e, seq: 0 });
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
for (const [project, snap] of Object.entries(fx.snapshots)) {
  for (const queue of snap.queues) {
    for (const t of queue.tasks) {
      if (t.status !== 'done' || !t.commit) continue;
      const commit = snap.commits.find((c) => c.hash.startsWith(t.commit!));
      const end = commit ? Date.parse(commit.date) : Date.now() - 86400000;
      const session = `session ${(parseInt(t.commit.slice(0, 6), 16) % 0xffffff).toString(16).padStart(6, '0')}`;
      const file = `src/${queue.name}/${slug(t.title)}.ts`;
      const steps: [string, string?][] = [
        [`command: /spec-run ${queue.name} ${t.id}`],
        [`Read ${queue.dir.replace(/^.*?(docs\/)/, '$1')}/${t.spec ?? ''}`],
        [`Read ${file}`],
        [`» Plan: change ${file}, add a test next to it, run the ${queue.name} tests.`],
        [`Edit ${file}`],
        [`Write test/${queue.name}/${slug(t.title)}.test.ts`],
        [`$ npm test -- ${queue.name}  # the ${queue.name} tests`, `✔ ${t.title.toLowerCase()} (3 ms)\n✔ ${queue.name}: the old tests still pass\nℹ tests 14  pass 14  fail 0`],
        [`» ${t.title}: done. The new test passes; committing.`],
      ];
      steps.forEach(([text, detail], i) => push({ project, time: new Date(end - (steps.length - i) * 41_000).toISOString(), source: 'agent', level: 'info', scope: session, task: t.id, text, detail }));
      push({ project, time: new Date(end + 2_000).toISOString(), source: 'queue', level: 'success', scope: queue.name, task: t.id, text: `${t.id} todo → done (${t.commit.slice(0, 7)}): ${t.title}` });
      if (commit) push({ project, time: commit.date, source: 'git', level: 'success', scope: queue.name, task: t.id, text: `commit ${commit.short} ${commit.subject}` });
    }
    const v = queue.verification;
    if (v?.date) push({ project, time: new Date(Date.parse(`${v.date}T12:00:00Z`)).toISOString(), source: 'gates', level: v.status === 'green' ? 'success' : 'error', scope: queue.name, task: null, text: v.status === 'green' ? `gates green at ${v.commit}` : `gates red at ${v.commit}: ${v.failed.join(', ')}` });
  }
}
// The running task so far.
const runSteps: [string, string?][] = [
  ['command: /spec-batch auth 8'],
  ['Agent: spec-run auth T02-02'],
  ['Read docs/specs/auth/02-reset.md'],
  ['Read src/auth/password-reset-mail.ts'],
  ['» The reset token has no expiry yet. Adding expiresAt (1 hour) and rejecting old links with 410.'],
  ['Edit src/auth/reset-link-expiry.ts'],
];
runSteps.forEach(([text], i) => push({ project: RUN.project, time: iso((runSteps.length - i) * 38_000), source: 'agent', level: 'info', scope: i < 2 ? 'session demo-batch' : 'session demo-run', task: i < 2 ? null : RUN.task, text }));
for (const e of fx.log) push({ ...e });
log.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
log.forEach((e, i) => (e.seq = i + 1));
let seq = log.length;

// What comes next, one step every few seconds (round and round: a demo has no end).
const LIVE: [string, string?, LogEvent['level']?][] = [
  ['Write test/auth/reset-link-expiry.test.ts'],
  ['$ npm test -- auth  # the auth tests', '✖ rejects a link older than an hour\n  expected 410, received 200\nℹ tests 15  pass 14  fail 1', 'warn'],
  ['» One test fails: the route checks the token before its age. Moving the expiry check first.'],
  ['Edit src/auth/routes.ts'],
  ['$ npm test -- auth  # the auth tests', '✔ rejects a link older than an hour (2 ms)\nℹ tests 15  pass 15  fail 0'],
  ['$ npm run typecheck'],
  ['» Reset link expiry: done. Links older than an hour answer 410; the test covers it.'],
  ['Read src/auth/password-reset-mail.ts'],
  ['Grep expiresAt in src/auth'],
  ['Edit src/auth/reset-link-expiry.ts'],
];
let liveI = 0;

// ---- the stand-ins for the server
let current: DemoSource | null = null;
class DemoSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 0;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  private focus: string | null;
  constructor(url: string) {
    this.focus = new URL(url, location.href).searchParams.get('focus');
    current = this;
    setTimeout(() => this.start(), 60);
  }
  private start() {
    if (this.readyState === 2) return;
    this.readyState = 1;
    this.onopen?.(new Event('open'));
    this.send({ type: 'hello', workspace: fx.hello });
    for (const s of Object.values(fx.summaries)) this.send({ type: 'summary', summary: s });
    for (const [project, items] of Object.entries(fx.waiting)) this.send({ type: 'waiting', project, items });
    this.send({ type: 'log', events: log, reset: true });
    this.sendSnapshot();
  }
  sendSnapshot() {
    const snap = this.focus ? fx.snapshots[this.focus] : null;
    if (snap && this.focus) this.send({ type: 'snapshot', project: this.focus, snapshot: { ...snap, generated: new Date().toISOString() } });
  }
  send(message: ServerMessage) {
    if (this.readyState === 1) this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  close() {
    this.readyState = 2;
    if (current === this) current = null;
  }
}

function tick() {
  const [text, detail, level = 'info'] = LIVE[liveI++ % LIVE.length]!;
  const event: LogEvent = { seq: ++seq, project: RUN.project, time: new Date().toISOString(), source: 'agent', level, scope: 'session demo-run', task: RUN.task, text, detail };
  log.push(event);
  const run = sessions[1]!;
  if (!text.startsWith('»')) run.lastAction = text;
  run.updated = sessions[0]!.updated = event.time;
  current?.send({ type: 'log', events: [event] });
  current?.send({ type: 'summary', summary: { ...fx.summaries[RUN.project]!, sessions: [...sessions] } });
  current?.sendSnapshot();
}

// Once, a while in: a task starts to wait for you (the banner at the top right).
function attention() {
  const item: AttentionItem = { project: 'api', projectName: 'api', queue: 'public-api', task: 'T01-03', kind: 'decision', title: 'Token lifetime', state: 'waiting', note: 'Options: 7 / 30 days. Recommendation: 30, with refresh tokens.' };
  current?.send({ type: 'attention', items: [item] });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function install() {
  (window as unknown as { EventSource: unknown }).EventSource = DemoSource;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, location.href);
    if (!url.pathname.startsWith('/api/')) return realFetch(input, init);
    if (url.pathname === '/api/session') return json({ token: null, writable: false });
    const scoped = url.pathname.match(/^\/api\/p\/([^/]+)\/(.+)$/);
    if (scoped && (init?.method ?? 'GET') === 'GET') {
      const answers = fx.get[decodeURIComponent(scoped[1]!)] ?? {};
      const key = `${scoped[2]}${url.search}`;
      if (key in answers) return json(answers[key]);
      // A short hash (a task commit): the recorded full one it starts with.
      const hash = url.searchParams.get('hash');
      const full = hash && Object.keys(answers).find((k) => k.startsWith(`commit?hash=${hash}`));
      if (full) return json(answers[full]);
    }
    return json({ error: 'not part of the demo' }, 404);
  };
  setInterval(tick, 3200);
  setTimeout(attention, 9000);
  // Say what this is, small, in a corner.
  const badge = document.createElement('a');
  badge.href = 'https://marcinmilewicz.github.io/volante-kit/';
  badge.target = '_top';
  badge.textContent = 'Demo · sample data';
  badge.setAttribute('style', 'position:fixed;right:14px;bottom:14px;z-index:50;padding:4px 10px;border-radius:20px;font:600 11.5px var(--sans);background:var(--accent-soft);color:var(--accent-text);box-shadow:inset 0 0 0 .5px var(--border);text-decoration:none;backdrop-filter:blur(8px)');
  document.body.appendChild(badge);
}
