// Closing a user task (decision, action, session, check) from the dashboard: what `queue.mjs set <dir> <id>
// status=done date=<today> note=<outcome>` does, then a commit of state.yaml alone when the queue is tracked and the
// file had nothing uncommitted before. When an agent (or the user) has state.yaml open with changes, the file is
// written and left for their commit - the dashboard never commits someone else's half-done edit.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { kit } from './kit.ts';
import { treeState } from './remove.ts';

export interface Closed {
  id: string;
  /** The commit of state.yaml, or null when it was left uncommitted (`why`). */
  commit: string | null;
  why: string | null;
}

function git(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 60_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()),
    );
  });
}

export function today(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * Sets a waiting user task to done. `outcome` (optional; required for a decision) replaces the note, as the close
 * command of the task drawer does. `queueDir` is relative to `root`.
 */
export async function closeTask(root: string, queueDir: string, queueName: string, id: string, opts: { outcome?: string; docsScope: string }): Promise<Closed> {
  const queue = kit.readQueue(join(root, queueDir));
  if (queue.error) throw new Error(`${queueName}: ${queue.error}`);
  const task = queue.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`${queueName} has no task ${id}`);
  if (!kit.userKinds.includes(task.kind)) throw new Error(`${id} is a ${task.kind} task - the agent closes it, not the dashboard`);
  if (task.status === 'done') throw new Error(`${id} is already done`);
  const outcome = (opts.outcome ?? '').trim();
  if (task.kind === 'decision' && !outcome) throw new Error(`${id} is a decision - write the answer, it goes into note`);
  const file = join(queueDir, kit.stateFile);
  const before = treeState(root, file);
  kit.setFields(queue, id, ['status=done', `date=${today()}`, ...(outcome ? [`note=${outcome}`] : [])]);
  if (!before.tracked) return { id, commit: null, why: `${kit.stateFile} is not in git` };
  if (before.dirty.length) return { id, commit: null, why: `${kit.stateFile} already had uncommitted changes - it goes with their commit` };
  const scope = opts.docsScope.replace(/<[^>]*>/g, queueName);
  try {
    await git(root, ['commit', '-q', '-m', `${scope}: ${id} done (${task.kind}, closed in the dashboard)`, '--', file]);
  } catch (error) {
    return { id, commit: null, why: `the commit failed: ${(error as Error).message.split('\n').slice(-2).join(' ')}` };
  }
  return { id, commit: await git(root, ['rev-parse', '--short=9', 'HEAD']), why: null };
}
