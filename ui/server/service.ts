// volante-kit-ui service install|status|uninstall - the dashboard as a user service that starts with the machine
// (systemd on Linux, launchd on macOS), optionally on the tailnet through `tailscale serve`.
// volante-kit-ui remote add|remove|list - the other machines' dashboards in ui.json.
//
// The service file names node and the launcher by absolute path: no login shell, so it does not matter whether the
// shell is zsh or bash, or what .zshrc does. The PATH of the install is kept, so git and the notifiers are found.
// After a node upgrade (nvm) run `service install` again.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { checkRemote, configDir, configPath, readWorkspaceFile } from './registry.ts';

export const DEFAULT_PORT = 4317;
const DEFAULT_NAME = 'volante-kit-ui';
const MAC_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export const SERVICE_USAGE = `volante-kit-ui service install [--tailscale] [--allow-host <name>] [--port <n>] [--read-only] [--no-notify] [--dry-run]
volante-kit-ui service status
volante-kit-ui service uninstall [--tailscale] [--dry-run]
volante-kit-ui remote add <name> <url> | remote remove <name> | remote list

  service install   the dashboard as a user service that starts at login (systemd --user on Linux, a launchd agent on
                    macOS), over the repos of ui.json; run again after a node upgrade or a new version
    --tailscale     also put it on the tailnet: tailscale serve --https=<port>, and --allow-host for this machine's
                    tailnet name
    --dry-run       print the service file and the commands, change nothing
  service status    the service, the dashboard it runs, its tailnet address, where its log is
  service uninstall stop and remove the service (--tailscale: also its tailscale serve entry)
  remote add        show the projects of another machine's dashboard here: volante-kit-ui remote add mac https://my-mac.tailnet.ts.net:4317

  Install it globally first (npm install -g volante-kit-ui): a service cannot point into the npx cache.`;

type Platform = 'linux' | 'darwin';

export interface ServiceSpec {
  platform: Platform;
  name: string;
  node: string;
  bin: string;
  args: string[];
  env: Record<string, string>;
  home: string;
}

export interface ServiceFile {
  path: string;
  /** launchd label, or the systemd unit name */
  id: string;
  content: string;
  log: string;
}

const systemdQuote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function serviceLocation(platform: Platform, name: string, home: string): { path: string; id: string; log: string } {
  if (platform === 'linux') {
    return { path: join(home, '.config', 'systemd', 'user', `${name}.service`), id: `${name}.service`, log: `journalctl --user -u ${name} -f` };
  }
  const id = name === DEFAULT_NAME ? 'dev.volante-kit.ui' : `dev.volante-kit.${name}`;
  return { path: join(home, 'Library', 'LaunchAgents', `${id}.plist`), id, log: join(home, 'Library', 'Logs', `${name}.log`) };
}

/** The systemd unit or launchd plist for a spec - text only, nothing written. */
export function serviceFile(spec: ServiceSpec): ServiceFile {
  const where = serviceLocation(spec.platform, spec.name, spec.home);
  const command = [spec.node, spec.bin, ...spec.args];
  if (spec.platform === 'linux') {
    const content = `# Written by \`volante-kit-ui service install\` - run it again rather than editing this file.
[Unit]
Description=volante-kit ui - the dashboard of volante-kit queues
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
ExecStart=${command.map(systemdQuote).join(' ')}
${Object.entries(spec.env)
  .map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`)
  .join('\n')}
WorkingDirectory=%h
Restart=on-failure
RestartSec=10
TimeoutStopSec=15

[Install]
WantedBy=default.target
`;
    return { ...where, content };
  }
  const strings = (values: string[], indent: string) => values.map((v) => `${indent}<string>${xml(v)}</string>`).join('\n');
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by \`volante-kit-ui service install\` - run it again rather than editing this file. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(where.id)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(command, '    ')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(spec.env)
  .map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`)
  .join('\n')}
  </dict>
  <key>WorkingDirectory</key><string>${xml(spec.home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(where.log)}</string>
  <key>StandardErrorPath</key><string>${xml(where.log)}</string>
</dict>
</plist>
`;
  return { ...where, content };
}

/** This machine's name on the tailnet (`my-box.tail1234.ts.net`) from `tailscale status --json`, or null. */
export function tailnetName(statusJson: string): string | null {
  try {
    const status = JSON.parse(statusJson) as { BackendState?: string; Self?: { DNSName?: string } };
    if (status.BackendState !== 'Running') return null;
    return status.Self?.DNSName?.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

/** The tailnet addresses `tailscale serve` proxies to the dashboard's port, from `tailscale serve status --json`. */
export function servedAddresses(serveJson: string, port: number): string[] {
  try {
    const web = (JSON.parse(serveJson) as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> }).Web ?? {};
    return Object.entries(web)
      .filter(([, site]) => Object.values(site.Handlers ?? {}).some((h) => h.Proxy?.replace(/\/$/, '').match(new RegExp(`^(http://)?(127\\.0\\.0\\.1|localhost):${port}$`))))
      .map(([host]) => `https://${host.endsWith(':443') ? host.slice(0, -4) : host}`);
  } catch {
    return [];
  }
}

/** A name for this machine as a remote of another dashboard: the first label of its tailnet name, or the hostname. */
export function remoteNameFor(host: string): string {
  const name = host.split('.')[0]!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 31);
  return name || 'remote';
}

export function isNpxCache(path: string): boolean {
  return path.includes(`${sep}_npx${sep}`);
}

// ---------------------------------------------------------------------------------------------------------------------

interface Run {
  ok: boolean;
  out: string;
  err: string;
}

function run(command: string, args: string[]): Run {
  try {
    return { ok: true, out: execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }), err: '' };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: e.stdout ?? '', err: (e.stderr || e.message).trim() };
  }
}

function onPath(command: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, command))) return join(dir, command);
  }
  return null;
}

export function tailscaleBinary(platform: Platform): string | null {
  return onPath('tailscale') ?? (platform === 'darwin' && existsSync(MAC_TAILSCALE) ? MAC_TAILSCALE : null);
}

function portTaken(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(1000);
    socket.once('connect', () => (socket.destroy(), done(true)));
    socket.once('error', () => done(false));
    socket.once('timeout', () => (socket.destroy(), done(false)));
  });
}

async function answering(port: number): Promise<number | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/workspace`, { signal: AbortSignal.timeout(2000) });
    const body = (await res.json()) as { workspace?: { projects?: unknown[] } };
    return body.workspace?.projects?.length ?? null;
  } catch {
    return null;
  }
}

function serviceActive(platform: Platform, id: string): boolean {
  if (platform === 'linux') return run('systemctl', ['--user', 'is-active', '--quiet', id]).ok;
  return run('launchctl', ['print', `gui/${userInfo().uid}/${id}`]).ok;
}

interface Flags {
  tailscale: boolean;
  allowHosts: string[];
  port: number;
  readOnly: boolean;
  noNotify: boolean;
  dryRun: boolean;
  rest: string[];
}

function parseFlags(args: string[]): Flags {
  const flags: Flags = { tailscale: false, allowHosts: [], port: DEFAULT_PORT, readOnly: false, noNotify: false, dryRun: false, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--tailscale') flags.tailscale = true;
    else if (a === '--allow-host') flags.allowHosts.push(value());
    else if (a === '--port') flags.port = Number(value());
    else if (a === '--read-only') flags.readOnly = true;
    else if (a === '--no-notify') flags.noNotify = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else flags.rest.push(a);
  }
  if (!(Number.isInteger(flags.port) && flags.port > 0 && flags.port < 65536)) throw new Error('--port must be a port number');
  return flags;
}

/** Runs one command; `bin` is the launcher of this install. Returns the exit code. */
export async function serviceCommand(args: string[], bin: string): Promise<number> {
  const [group, action, ...rest] = args;
  try {
    if (group === 'remote') return await remoteCommand(action, rest);
    const platform = process.platform;
    if (platform !== 'linux' && platform !== 'darwin') throw new Error(`a service is set up on Linux (systemd) and macOS (launchd), not on ${platform}`);
    const flags = parseFlags(rest);
    // A test (or a second dashboard) can use another name; the default is the one the README describes.
    const name = process.env.VK_SERVICE_NAME || DEFAULT_NAME;
    if (action === 'install') return await install(platform, name, bin, flags);
    if (action === 'status') return await status(platform, name);
    if (action === 'uninstall') return uninstall(platform, name, flags);
    throw new Error(`unknown command: service ${action ?? ''}`.trim());
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${SERVICE_USAGE}`);
    return 2;
  }
}

function step(dryRun: boolean, command: string, args: string[], { tolerate = false } = {}): void {
  const shown = [command, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
  if (dryRun) {
    console.log(`  would run: ${shown}`);
    return;
  }
  const result = run(command, args);
  if (!result.ok && !tolerate) throw new Error(`${shown} failed:\n${result.err}`);
}

async function install(platform: Platform, name: string, bin: string, flags: Flags): Promise<number> {
  const launcher = realpathSync(bin);
  if (isNpxCache(launcher)) {
    throw new Error('this volante-kit-ui runs from the npx cache, which npm may clear - install it first:\n  npm install -g volante-kit-ui\n  volante-kit-ui service install');
  }
  const home = homedir();
  const allowHosts = [...flags.allowHosts];
  let tailscale: { binary: string; host: string } | null = null;
  if (flags.tailscale) {
    const binary = tailscaleBinary(platform);
    if (!binary) throw new Error('tailscale is not installed (or not on PATH) - install it from tailscale.com, or leave out --tailscale');
    const host = tailnetName(run(binary, ['status', '--json']).out);
    if (!host) throw new Error('tailscale is not connected - run `tailscale up` (or sign in in the Tailscale app) first');
    tailscale = { binary, host };
    if (!allowHosts.includes(host)) allowHosts.push(host);
  }
  const path = [...new Set((process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(Boolean))].join(delimiter);
  const env: Record<string, string> = { PATH: path };
  if (flags.port !== DEFAULT_PORT) env.PORT = String(flags.port);
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) if (process.env[key]) env[key] = process.env[key]!;
  const file = serviceFile({
    platform,
    name,
    node: process.execPath,
    bin: launcher,
    args: [...allowHosts.flatMap((h) => ['--allow-host', h]), ...(flags.readOnly ? ['--read-only'] : []), ...(flags.noNotify ? ['--no-notify'] : [])],
    env,
    home,
  });

  if (!serviceActive(platform, file.id) && (await portTaken(flags.port))) {
    console.log(`! port ${flags.port} is taken - a dashboard started by hand? Stop it (Ctrl-C), or the service starts on the next free port${tailscale ? ' and tailscale serve points at the wrong one' : ''}.\n`);
  }

  if (flags.dryRun) console.log(`${file.path}:\n\n${file.content}`);
  else {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.content);
    console.log(`wrote ${file.path}`);
  }
  if (platform === 'linux') {
    step(flags.dryRun, 'systemctl', ['--user', 'daemon-reload']);
    step(flags.dryRun, 'systemctl', ['--user', 'enable', file.id]);
    step(flags.dryRun, 'systemctl', ['--user', 'restart', file.id]);
  } else {
    const domain = `gui/${userInfo().uid}`;
    step(flags.dryRun, 'launchctl', ['bootout', `${domain}/${file.id}`], { tolerate: true });
    step(flags.dryRun, 'launchctl', ['bootstrap', domain, file.path]);
  }
  if (tailscale) {
    try {
      step(flags.dryRun, tailscale.binary, ['serve', '--bg', `--https=${flags.port}`, `http://127.0.0.1:${flags.port}`]);
    } catch (error) {
      const hint = platform === 'linux' ? '\nOn Linux tailscale serve needs your user as the operator once: sudo tailscale set --operator=$USER' : '';
      throw new Error(`${(error as Error).message}${hint}\nHTTPS has to be on for the tailnet too (admin console, DNS: MagicDNS and HTTPS Certificates).`);
    }
  }
  if (flags.dryRun) return 0;

  let projects: number | null = null;
  for (let i = 0; i < 20 && projects === null; i++) {
    await new Promise((r) => setTimeout(r, 500));
    projects = await answering(flags.port);
  }
  const lines = [
    projects === null
      ? `! the service started, but nothing answers on port ${flags.port} yet - see the log: ${file.log}`
      : `OK the dashboard runs as a service: http://localhost:${flags.port} (${projects} project${projects === 1 ? '' : 's'})`,
  ];
  if (tailscale) {
    const url = `https://${tailscale.host}${flags.port === 443 ? '' : `:${flags.port}`}`;
    lines.push(`   on the tailnet: ${url}`, `   on another machine, to see this one's projects there: volante-kit-ui remote add ${remoteNameFor(tailscale.host)} ${url}`);
  }
  if (!existsSync(configPath())) lines.push(`   which repos: none listed yet - put {"scan": ["~/dev"]} into ${configPath()}`);
  lines.push(`   log: ${file.log}`);
  if (platform === 'linux' && run('loginctl', ['show-user', userInfo().username, '--property=Linger', '--value']).out.trim() === 'no') {
    lines.push('   it starts at your login; to start it at boot (a server you do not log into): loginctl enable-linger $USER');
  }
  console.log(lines.join('\n'));
  return projects === null ? 1 : 0;
}

async function status(platform: Platform, name: string): Promise<number> {
  const where = serviceLocation(platform, name, homedir());
  const installed = existsSync(where.path);
  const active = installed && serviceActive(platform, where.id);
  console.log(`service   ${installed ? where.path : 'not installed (volante-kit-ui service install)'}`);
  if (installed) console.log(`          ${active ? 'running' : 'not running'}${platform === 'linux' ? ` (${run('systemctl', ['--user', 'is-enabled', where.id]).out.trim() || 'not enabled'})` : ''}`);
  let port = DEFAULT_PORT;
  try {
    port = (JSON.parse(readFileSync(join(configDir(), 'server.json'), 'utf8')) as { port: number }).port || port;
  } catch {}
  const projects = await answering(port);
  console.log(`dashboard ${projects === null ? `nothing answers on port ${port}` : `http://localhost:${port} (${projects} project${projects === 1 ? '' : 's'})`}`);
  const binary = tailscaleBinary(platform);
  if (binary) {
    const served = servedAddresses(run(binary, ['serve', 'status', '--json']).out, port);
    console.log(`tailnet   ${served.length ? served.join(', ') : `not served (volante-kit-ui service install --tailscale)`}`);
  }
  const { file, errors, exists } = readWorkspaceFile(configPath());
  console.log(`ui.json   ${exists ? `${configPath()} - ${file.scan.length} scan${file.scan.length === 1 ? '' : 's'}, ${file.repos.length} repo${file.repos.length === 1 ? '' : 's'}, remotes: ${file.remotes.map((r) => r.name).join(', ') || 'none'}` : `none (${configPath()})`}`);
  for (const e of errors) console.log(`          ! ${e}`);
  if (installed) console.log(`log       ${where.log}`);
  return installed && active && projects !== null ? 0 : 1;
}

function uninstall(platform: Platform, name: string, flags: Flags): number {
  const where = serviceLocation(platform, name, homedir());
  if (!existsSync(where.path) && !flags.tailscale) {
    console.log(`no service at ${where.path} - nothing to remove`);
    return 0;
  }
  if (existsSync(where.path)) {
    if (platform === 'linux') step(flags.dryRun, 'systemctl', ['--user', 'disable', '--now', where.id], { tolerate: true });
    else step(flags.dryRun, 'launchctl', ['bootout', `gui/${userInfo().uid}/${where.id}`], { tolerate: true });
    if (flags.dryRun) console.log(`  would remove ${where.path}`);
    else rmSync(where.path);
    if (platform === 'linux') step(flags.dryRun, 'systemctl', ['--user', 'daemon-reload']);
  }
  if (flags.tailscale) {
    const binary = tailscaleBinary(platform);
    if (binary) step(flags.dryRun, binary, ['serve', `--https=${flags.port}`, 'off'], { tolerate: true });
  }
  if (!flags.dryRun) console.log(`removed the service${flags.tailscale ? ' and its tailscale serve entry' : ''}; ui.json stays (${configPath()})`);
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------

function readRaw(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${path} must hold a JSON object`);
  return raw as Record<string, unknown>;
}

/** remote add|remove|list on ui.json; `path` is for tests. */
export async function remoteCommand(action: string | undefined, args: string[], path = configPath()): Promise<number> {
  if (action === 'list' || action === undefined) {
    const { file, errors } = readWorkspaceFile(path);
    for (const r of file.remotes) console.log(`${r.name}  ${r.url}`);
    if (!file.remotes.length) console.log(`no remotes in ${path}`);
    for (const e of errors) console.log(`! ${e}`);
    return errors.length ? 1 : 0;
  }
  const raw = readRaw(path);
  const remotes = Array.isArray(raw.remotes) ? (raw.remotes as { name?: unknown; url?: unknown }[]) : [];
  if (action === 'add') {
    const remote = checkRemote(args[0], args[1]);
    if (typeof remote === 'string') throw new Error(remote);
    const existing = remotes.findIndex((r) => r?.name === remote.name);
    if (existing === -1) remotes.push(remote);
    else remotes[existing] = remote;
    raw.remotes = remotes;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
    let reachable = false;
    try {
      reachable = (await fetch(`${remote.url}/api/workspace`, { signal: AbortSignal.timeout(4000) })).ok;
    } catch {}
    console.log(`${existing === -1 ? 'added' : 'updated'} ${remote.name} = ${remote.url} in ${path}
  ${reachable ? 'it answers now' : 'it does not answer now - it is followed once it is up (is it running there, with --allow-host for that name?)'}
  a running dashboard reads ui.json again within 30 s`);
    return 0;
  }
  if (action === 'remove') {
    const left = remotes.filter((r) => r?.name !== args[0]);
    if (left.length === remotes.length) throw new Error(`no remote "${args[0] ?? ''}" in ${path}`);
    raw.remotes = left;
    writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
    console.log(`removed ${args[0]} from ${path}`);
    return 0;
  }
  throw new Error(`unknown command: remote ${action}`);
}
