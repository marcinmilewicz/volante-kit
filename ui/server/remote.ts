// The dashboard on a machine you reach over SSH. The server stays on 127.0.0.1 (the security model stands on that),
// so the way in is an SSH tunnel from your own machine: the browser there opens http://localhost:<port> and the
// Host header stays localhost. Opening a browser on the remote machine would be pointless (or fail: no xdg-open).

/** An SSH session: OpenSSH sets SSH_CONNECTION ("client-ip client-port server-ip server-port") and SSH_CLIENT. */
export function sshSession(env: NodeJS.ProcessEnv = process.env): { server: string | null } | null {
  const connection = env.SSH_CONNECTION ?? env.SSH_CLIENT;
  if (!connection && !env.SSH_TTY) return null;
  const server = env.SSH_CONNECTION?.trim().split(/\s+/)[2] ?? null;
  return { server };
}

/** Editors with Remote SSH (VS Code, Cursor) forward a printed localhost port on their own. */
export function editorForwards(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TERM_PROGRAM === 'vscode' || Boolean(env.VSCODE_IPC_HOOK_CLI);
}

/** What to run on your own machine to open the dashboard of this SSH session. */
export function tunnelHint(port: number, user: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const ssh = sshSession(env);
  if (!ssh) return null;
  const host = ssh.server ? `${user}@${ssh.server}` : `${user}@<this host>`;
  const lines = [
    'this is an SSH session - the dashboard listens on this machine only. On your own machine run:',
    `    ssh -N -L ${port}:127.0.0.1:${port} ${host}`,
    `  (or your ssh alias for it; another local port if ${port} is taken there: -L 4400:127.0.0.1:${port}),`,
    `  then open http://localhost:${port}`,
  ];
  if (editorForwards(env)) lines.push(`  In VS Code / Cursor Remote SSH the port is forwarded for you: Ports tab, ${port}.`);
  return lines.join('\n');
}
