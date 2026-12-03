// The kit's own modules, imported as they are: the dashboard reads queues with the same code the loop uses
// (core/skills/spec-prep/queue.mjs), so it never shows a queue differently from how `queue.mjs next` sees it.
import {
  AGENT_KINDS,
  STATE_FILE,
  USER_KINDS,
  lintQueue,
  nextTask,
  pendingVerification,
  readQueue,
  setFields,
} from '../../core/skills/spec-prep/queue.mjs';
import { KIT_VERSION, loadProject } from '../../lib/config.mjs';

export interface KitTask {
  id: string;
  title: string;
  kind: string;
  spec: string | null;
  depends_on: string[];
  status: string;
  date: string | null;
  commit: string | null;
  gates: string[];
  read: string[];
  scope: string | null;
  done_when: string[];
  note: string | null;
}

export interface KitQueue {
  dir: string;
  name: string;
  path: string;
  doc: Record<string, unknown> | null;
  tasks: KitTask[];
  error: string | null;
}

export interface KitConfig {
  format: number;
  rules_file: string;
  language: { content: string };
  queue: { root: string; unit: string; example: string; committed: boolean; cross_deps: boolean };
  paths: { skills: string; agents: string };
  commit: { example: string; docs_scope: string; coauthor: boolean };
  verify: { mode: string; gates: { name: string; run: string }[]; final: { name: string; run: string }[] };
}

export const kit = {
  version: KIT_VERSION as string,
  stateFile: STATE_FILE as string,
  agentKinds: AGENT_KINDS as string[],
  userKinds: USER_KINDS as string[],
  readQueue: (dir: string) => readQueue(dir) as KitQueue,
  lintQueue: (dir: string, opts: { crossDeps?: boolean }) => lintQueue(dir, opts) as { rows: number; errors: string[]; warnings: string[] },
  nextTask: (queue: KitQueue, opts: { kind?: string } = {}) => nextTask(queue, opts) as KitTask | null,
  pendingVerification: (queue: KitQueue) => pendingVerification(queue) as { pending: boolean; tasks: string[]; reason: string },
  setFields: (queue: KitQueue, id: string, assignments: string[]) => setFields(queue, id, assignments) as Record<string, unknown>,
  loadProject: (configPath: string) => loadProject(configPath) as { config: KitConfig; errors: string[] },
};
