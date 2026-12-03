// Removing a queue. Any queue can go: a finished one (every task done, the work verified: gates green, nothing
// pending, a clean directory, no agent on it, no other queue depending on it) after one confirmation; any other only
// when the request says so explicitly (`unfinished: true`, after the user typed its name and saw the warnings). The
// server checks all of it again right before it removes anything - the UI only shows the icon.
//
// Removal stays recoverable: a tracked queue is removed with `git rm` in one commit of that directory alone (restore:
// `git checkout <commit>^ -- <dir>`); a queue outside git (`queue.committed: false`) goes to the system trash, and so
// does a tracked directory with uncommitted changes, before its commit (the changes are in the trash, not in git).
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentSession, Project, Queue } from '../shared/types.ts';

export interface TreeState {
  /** Some file of the directory is tracked by git. */
  tracked: boolean;
  /** `git status` lines of the directory: uncommitted or untracked files. */
  dirty: string[];
}

export function treeState(root: string, dir: string): TreeState {
  const run = (args: string[]) => {
    try {
      return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  return {
    tracked: run(['ls-files', '--', dir]) !== '',
    dirty: run(['status', '--porcelain=v1', '--untracked-files=all', '--', dir]).split('\n').filter(Boolean),
  };
}

/**
 * treeState of many queue directories under one base (queue.root), with two git calls in all instead of two per
 * queue: a repo with 45 queues paid 90 `git` processes after every commit. The removal itself still asks git about
 * its one directory, fresh (treeState).
 */
export function treeStates(root: string, base: string): (dir: string) => TreeState {
  const run = (args: string[]) => {
    try {
      return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return null;
    }
  };
  let listed: { tracked: string[]; status: string[] } | null = null;
  const load = () => {
    const tracked = run(['ls-files', '-z', '--', base]);
    const status = run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', base]);
    // -z: "XY path\0", a rename or copy adds "\0old-path"; the path is the new one.
    const entries: string[] = [];
    const parts = (status ?? '').split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i] ?? '';
      if (entry.length < 4) continue;
      entries.push(entry);
      if (entry[0] === 'R' || entry[0] === 'C') i += 1;
    }
    return { tracked: (tracked ?? '').split('\0').filter(Boolean), status: entries };
  };
  return (dir: string) => {
    listed ??= load();
    const prefix = `${dir.replace(/\/+$/, '')}/`;
    return {
      tracked: listed.tracked.some((f) => f.startsWith(prefix)),
      dirty: listed.status.filter((line) => line.slice(3).startsWith(prefix)),
    };
  };
}

type Removable = Queue['removable'];
const no = (reason: string): Removable => ({ ok: false, reason });

/** Why the queue is not finished (every task done, the work verified), or null when it is. */
export function unfinishedReason(queue: Omit<Queue, 'removable'>, project: Project): string | null {
  if (queue.error) return `state.yaml cannot be read: ${queue.error}`;
  if (!queue.counts.total) return 'the queue has no tasks';
  if (queue.counts.done !== queue.counts.total) return `${queue.counts.total - queue.counts.done} of ${queue.counts.total} tasks are not done`;
  if (verificationRecorded(project)) {
    if (queue.verification?.status !== 'green') return queue.verification ? 'the gates are red' : 'the gates never ran on this queue';
    if (queue.pending.pending) return `work not verified yet (${queue.pending.reason})`;
  }
  return null;
}

/** Verification is recorded only when gates run once per run (run and spec mode) and there are gates. */
const verificationRecorded = (project: Project) => project.verifyMode !== 'task' && project.gates.some((g) => !g.final);

/** What the queue itself says: finished (all done, verified, a clean directory) or not, and why. */
export function ownRemovability(queue: Omit<Queue, 'removable'>, tree: TreeState | null, project: Project): Removable {
  if (!tree) return no('the directory was not checked');
  const how = tree.tracked ? 'commit' : 'trash';
  const warnings = tree.dirty.length && tree.tracked ? [`uncommitted changes in the directory (${tree.dirty.length}) - they go to the system trash, not into git`] : [];
  const open = unfinishedReason(queue, project);
  if (open || warnings.length) return { ok: true, finished: false, reason: open ?? warnings[0]!, how, warnings };
  return { ok: true, finished: true, reason: verificationRecorded(project) ? 'every task done, gates green' : 'every task done', how, warnings };
}

/** What the rest of the repo says: an agent on it, another queue depending on it - warnings, not a refusal. */
export function removability(queue: Queue, queues: Queue[], sessions: AgentSession[]): Removable {
  if (!queue.removable.ok) return queue.removable;
  const warnings = [...(queue.removable.warnings ?? [])];
  const agent = sessions.find((s) => s.active && s.queue === queue.name);
  if (agent) warnings.push(`an agent is working on it (${agent.task ?? agent.id}) - stop it first, or it may write files back`);
  const user = queues.find((q) => q.name !== queue.name && q.tasks.some((t) => t.depends_on.some((d) => d.startsWith(`${queue.name}/`))));
  if (user) warnings.push(`queue ${user.name} depends on its tasks - its dependencies break`);
  if (warnings.length === (queue.removable.warnings ?? []).length) return queue.removable;
  return { ...queue.removable, finished: false, reason: queue.removable.finished ? warnings[0]! : queue.removable.reason, warnings };
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()),
    );
  });
}

/** The system trash: macOS ~/.Trash, freedesktop ~/.local/share/Trash; null elsewhere. */
export function defaultTrash(): string | null {
  if (process.platform === 'darwin') return join(homedir(), '.Trash');
  if (process.platform === 'linux') return join(homedir(), '.local', 'share', 'Trash');
  return null;
}

function renameOrCopy(from: string, to: string) {
  try {
    renameSync(from, to);
  } catch {
    // another volume: copy, then remove
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function moveToTrash(dir: string, trash: string): string {
  const freedesktop = existsSync(join(trash, 'files')) || basename(trash) === 'Trash';
  const files = freedesktop ? join(trash, 'files') : trash;
  mkdirSync(files, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = join(files, `${basename(dir)} ${stamp}`);
  renameOrCopy(dir, target);
  if (freedesktop) {
    mkdirSync(join(trash, 'info'), { recursive: true });
    writeFileSync(join(trash, 'info', `${basename(target)}.trashinfo`), `[Trash Info]\nPath=${encodeURI(dir)}\nDeletionDate=${new Date().toISOString().slice(0, 19)}\n`);
  }
  return target;
}

export interface Removed {
  commit: string | null;
  trashed: string | null;
  files: number;
}

/**
 * Removes the queue directory. Tracked: `git rm -r` and a commit of that directory alone (other staged changes stay
 * out of it); when the commit fails (a hook), the directory is restored. A tracked directory with uncommitted changes
 * goes to the trash first, whole, so those changes are not lost. Leftover ignored files go to the trash too.
 */
export async function removeQueue(root: string, queue: Queue, opts: { docsScope: string; trash: string | null }): Promise<Removed> {
  const dir = join(root, queue.dir);
  if (!existsSync(dir)) throw new Error(`${queue.dir} does not exist`);
  const files = readdirSync(dir).length;
  const tree = treeState(root, queue.dir);
  if (!tree.tracked) {
    if (!opts.trash) throw new Error('no system trash on this platform - remove the directory by hand');
    return { commit: null, trashed: moveToTrash(dir, opts.trash), files };
  }
  if (tree.dirty.length && !opts.trash) throw new Error(`${queue.dir} has uncommitted changes and this platform has no system trash to keep them - commit or discard them first`);
  const scope = opts.docsScope.replace(/<[^>]*>/g, queue.name);
  let message: string;
  if (queue.removable.finished) {
    const verified = queue.verification?.commit ? `, gates green at ${queue.verification.commit}` : '';
    const tasks = queue.counts.total === 1 ? 'its task done' : `all ${queue.counts.total} tasks done`;
    message = `${scope}: remove the finished queue ${queue.name} (${tasks}${verified})`;
  } else {
    const state = queue.error ? 'state.yaml unreadable' : `${queue.counts.done} of ${queue.counts.total} tasks done`;
    message = `${scope}: remove the unfinished queue ${queue.name} (${state})`;
  }
  // Dirty: the whole directory (with the uncommitted changes) goes to the trash first; git only records the removal.
  const trashedFirst = tree.dirty.length ? moveToTrash(dir, opts.trash!) : null;
  try {
    await git(root, ['rm', '-r', '-q', '-f', ...(trashedFirst ? ['--cached'] : []), '--', queue.dir]);
    await git(root, ['commit', '-q', '-m', message, '--', queue.dir]);
  } catch (error) {
    if (trashedFirst) {
      await git(root, ['reset', '-q', '--', queue.dir]).catch(() => {});
      renameOrCopy(trashedFirst, dir);
      rmSync(`${join(opts.trash!, 'info', basename(trashedFirst))}.trashinfo`, { force: true });
    } else {
      await git(root, ['restore', '--staged', '--worktree', '--source=HEAD', '--', queue.dir]).catch(() => {});
    }
    throw new Error(`the commit failed, ${queue.dir} is restored: ${(error as Error).message.split('\n').slice(-3).join(' ')}`);
  }
  const commit = await git(root, ['rev-parse', '--short=9', 'HEAD']);
  let trashed = trashedFirst;
  if (!trashed && existsSync(dir) && opts.trash) trashed = moveToTrash(dir, opts.trash); // ignored leftovers
  return { commit, trashed, files };
}
