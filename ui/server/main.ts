// volante-kit-ui [repo...] [--scan <dir>]: one dashboard over the volante-kit queues of one or many repos, on
// http://127.0.0.1:<port>. A second `volante-kit-ui` (another repo, another terminal) adds its repo to the dashboard
// already running instead of starting another server.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { defaultCacheDir } from './cache.ts';
import { DEFAULT_DEPTH, type ScanRoot, configDir, configPath, gitTop } from './registry.ts';
import { sshSession, tunnelHint } from './remote.ts';
import { SERVICE_USAGE, serviceCommand } from './service.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = `volante-kit-ui [repo...] [--scan <dir>] [--depth <n>] [--no-config] [--new]
              [--port <n>] [--open] [--no-notify] [--notify] [--read-only] [--allow-host <name>]

  The dashboard of volante-kit queues: tasks done and to do, what waits for you, verification, and a live log of
  the agents (Claude Code and opencode sessions, spec-run subagents, the headless loop, gate runs) - of one repo or
  of all your repos at once.

  Which repos:
    repo...          these repos (default: the one you are in)
    --scan <dir>     every repo with a .volante-kit/config.json under <dir>, down --depth levels (default ${DEFAULT_DEPTH});
                     repeatable
    ~/.config/volante-kit/ui.json  (or $XDG_CONFIG_HOME) - the repos and scans of this machine, used every time:
                     {"scan": ["~/dev"], "repos": ["~/work/x"], "exclude": ["~/dev/archive"], "worktrees": true,
                      "remotes": [{"name": "mac", "url": "https://mac.tailnet.ts.net:4317"}]}
                     remotes: other machines' dashboards - their projects are shown too, offline ones greyed
    --no-config      ignore ui.json
  The git worktrees of the repos found are shown too (an agent in a worktree has its own transcripts and queue).
  New repos are picked up every 30 s.

  One dashboard: when one already runs, the repo you are in is added to it and opened there - no second server.
  --new (or --port) starts a separate one anyway.

  Listens on 127.0.0.1 only. The one thing it writes: removing a queue when you click its trash icon and confirm
  (an unfinished one only after typing its name) - a git commit, or the trash for a local queue; --read-only turns
  that off. A desktop notification comes when a task starts waiting for you (or the agent stops on one);
  --no-notify turns it off. Over SSH it prints the ssh -L command that opens it on your own machine instead of
  starting a browser on the remote one, and desktop notifications are off (--notify turns them on).
  --allow-host <name> answers requests addressed to <name> too (repeatable) - e.g. the machine's Tailscale name
                   behind \`tailscale serve --https=4317 http://127.0.0.1:4317\`. Only for a name you trust.

Always on, on the tailnet, other machines:

${SERVICE_USAGE.replace(/^/gm, '  ')}`;

interface Flags {
  repos: string[];
  scan: ScanRoot[];
  port: number | null;
  noConfig: boolean;
  fresh: boolean;
  open: boolean;
  notify: boolean | null;
  readOnly: boolean;
  allowHosts: string[];
}

function parse(args: string[]): Flags | string {
  const flags: Flags = { repos: [], scan: [], port: null, noConfig: false, fresh: false, open: false, notify: null, readOnly: false, allowHosts: [] };
  let depth = DEFAULT_DEPTH;
  const scans: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === '--port') flags.port = Number(value());
      else if (a === '--scan') scans.push(value());
      else if (a === '--depth') depth = Number(value());
      else if (a === '--no-config') flags.noConfig = true;
      else if (a === '--new') flags.fresh = true;
      else if (a === '--open') flags.open = true;
      else if (a === '--notify') flags.notify = true;
      else if (a === '--no-notify') flags.notify = false;
      else if (a === '--read-only') flags.readOnly = true;
      else if (a === '--allow-host') flags.allowHosts.push(value());
      else if (a.startsWith('--')) return `unknown option ${a}`;
      else flags.repos.push(resolve(a));
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (flags.port !== null && !(Number.isInteger(flags.port) && flags.port > 0 && flags.port < 65536)) return '--port must be a port number';
  if (!Number.isInteger(depth) || depth < 0 || depth > 6) return '--depth must be a whole number from 0 to 6';
  flags.scan = scans.map((s) => ({ path: resolve(s), depth }));
  return flags;
}

/** The running dashboard, as it wrote itself down: pid, port, instance, and the token for adding a repo. */
interface ServerFile {
  pid: number;
  port: number;
  instance: string;
  token: string;
}

const serverFile = () => join(configDir(), 'server.json');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function runningServer(): Promise<ServerFile | null> {
  let file: ServerFile;
  try {
    file = JSON.parse(readFileSync(serverFile(), 'utf8'));
  } catch {
    return null;
  }
  if (!file.pid || !alive(file.pid)) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${file.port}/api/workspace`, { signal: AbortSignal.timeout(1500) });
    const body = (await res.json()) as { workspace?: { instance?: string } };
    return body.workspace?.instance === file.instance ? file : null;
  } catch {
    return null;
  }
}

function writeServerFile(file: ServerFile) {
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(serverFile(), `${JSON.stringify(file)}\n`, { mode: 0o600 });
    chmodSync(serverFile(), 0o600);
  } catch {
    // no config dir we can write: the next start simply starts its own server
  }
}

function removeServerFile(instance: string) {
  try {
    if ((JSON.parse(readFileSync(serverFile(), 'utf8')) as ServerFile).instance === instance) rmSync(serverFile());
  } catch {}
}

function openBrowser(url: string, port: number) {
  const hint = tunnelHint(port, userInfo().username);
  if (hint) {
    console.log(`  ${hint}`);
    return;
  }
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  // No browser opener (a server without a desktop) must not take the dashboard down.
  const child = spawn(opener, [url], { stdio: 'ignore', detached: true });
  child.on('error', () => console.log(`  could not start a browser (${opener}) - open ${url} yourself`));
  child.unref();
}

async function main(args: string[]) {
  // `service ...` and `remote ...` set the dashboard up; a repo directory of that name is ./service.
  if (args[0] === 'service' || args[0] === 'remote') {
    process.exitCode = await serviceCommand(args, join(HERE, '..', 'bin', 'volante-kit-ui.mjs'));
    return;
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const flags = parse(args);
  if (typeof flags === 'string') {
    console.error(`${flags}\n\n${USAGE}`);
    process.exit(2);
  }
  const configFile = flags.noConfig ? null : configPath();
  const repos: string[] = [];
  for (const dir of flags.repos.length ? flags.repos : [resolve(process.env.VK_REPO ?? '.')]) {
    const top = await gitTop(dir);
    if (top) repos.push(top);
    else if (flags.repos.length) {
      console.error(`${dir} is not inside a git repository`);
      process.exit(2);
    }
  }
  if (!repos.length && !flags.scan.length && !(configFile && existsSync(configFile))) {
    console.error(`${resolve('.')} is not inside a git repository.\nName repos (volante-kit-ui ~/dev/a ~/dev/b), scan a directory (--scan ~/dev), or list them in ${configPath()}.`);
    process.exit(2);
  }
  const start = repos[0] ?? null;

  // One dashboard: hand the repo to the one already running.
  if (!flags.fresh && flags.port === null && !flags.scan.length && !flags.noConfig) {
    const running = await runningServer();
    if (running) {
      let id: string | null = null;
      for (const root of repos) {
        const res = await fetch(`http://127.0.0.1:${running.port}/api/projects`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-vk-token': running.token },
          body: JSON.stringify({ root }),
        });
        const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
        if (!res.ok) {
          console.error(`the dashboard running on port ${running.port} did not take ${root}: ${body.error ?? res.statusText}`);
          process.exit(1);
        }
        if (root === start) id = body.id ?? null;
      }
      const url = `http://localhost:${running.port}/${id ? `#/p/${encodeURIComponent(id)}` : ''}`;
      console.log(`volante-kit ui is already running (pid ${running.pid})${start ? ` - ${start} is on it` : ''}\n  ${url}\n  (--new starts a separate dashboard)`);
      if (flags.open) openBrowser(url, running.port);
      return;
    }
  }

  const remote = sshSession() !== null;
  const notify = flags.notify ?? !remote;
  const app = createApp({
    repos,
    scan: flags.scan,
    configFile,
    start,
    staticDir: join(HERE, '..', 'dist'),
    notify,
    readOnly: flags.readOnly,
    allowHosts: flags.allowHosts,
    cacheDir: defaultCacheDir(),
  });
  const server = createServer((req, res) => app.handle(req, res));
  const port = flags.port ?? Number(process.env.PORT ?? 4317);
  let attempt = 0;
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE' && attempt < 20) {
      attempt += 1;
      server.listen(port + attempt, '127.0.0.1');
      return;
    }
    console.error(error.message);
    process.exit(1);
  });
  server.on('listening', () => {
    const address = server.address();
    const actual = typeof address === 'object' && address ? address.port : port;
    const url = `http://localhost:${actual}`;
    app.workspace.setUrl(url);
    const { instance } = app.workspace.info();
    // A separate dashboard (--new, --port) does not take over the one others find.
    if (!flags.fresh && flags.port === null) writeServerFile({ pid: process.pid, port: actual, instance, token: app.token });
    const via = app.workspace.notify;
    const off = !notify ? (remote && flags.notify === null ? 'off over SSH (--notify turns them on)' : 'off') : 'no notifier on this machine';
    console.log(`volante-kit ui\n  ${url}\n  notifications: ${via ?? off}`);
    // Over SSH this prints the tunnel to open it from your own machine, --open or not.
    if (flags.open || remote) openBrowser(url, actual);
    void app.ready.then(() => {
      const { projects, config } = app.workspace.info();
      console.log(`  ${projects.length} project${projects.length === 1 ? '' : 's'}: ${projects.map((p) => p.name).join(', ') || '(none found)'}`);
      if (configFile && existsSync(configFile)) console.log(`  workspace: ${configFile}`);
      for (const e of config.errors) console.log(`  ! ${e}`);
    });
  });
  server.listen(port, '127.0.0.1');
  const stop = () => {
    removeServerFile(app.workspace.info().instance);
    app.close();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

void main(process.argv.slice(2));
