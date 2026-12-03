import type { TaskTiming } from '../../shared/types.ts';
import { clock, day, duration } from '../format.ts';
import { useNow } from '../live.ts';

/** Seconds of a timing at `now`: finished runs plus the running one. */
export function totalSeconds(timing: TaskTiming, now: number): number {
  return timing.finishedSeconds + (timing.runningSince ? Math.max(0, (now - Date.parse(timing.runningSince)) / 1000) : 0);
}

function describe(timing: TaskTiming): string {
  if (timing.source === 'commits') return 'Estimate: from the previous commit to the task commit (no agent transcript left for this task)';
  const runs = timing.runs.length;
  return `Agent time from the agent sessions, ${runs} run${runs === 1 ? '' : 's'}${timing.runningSince ? ', one running now' : ''}`;
}

/** The duration of a task; a running task counts up every second. */
export function TaskTime({ timing, precise = false }: { timing: TaskTiming; precise?: boolean }) {
  const now = useNow(timing.runningSince ? 1000 : 60_000);
  const seconds = totalSeconds(timing, now);
  const runs = timing.runs.length;
  return (
    <span className={`task-time ${timing.runningSince ? 'running' : ''} ${timing.source === 'commits' ? 'estimate' : ''}`} title={describe(timing)}>
      {timing.runningSince ? '⏱ ' : ''}
      {timing.source === 'commits' ? '≈ ' : ''}
      {duration(seconds, precise || Boolean(timing.runningSince))}
      {runs > 1 && <span className="task-time-runs"> ×{runs}</span>}
    </span>
  );
}

function when(iso: string): string {
  const today = new Date().toDateString() === new Date(iso).toDateString();
  return today ? clock(iso) : `${day(iso)} ${clock(iso)}`;
}

/** Every run of a task with its start, end and length, for the task drawer. */
export function RunList({ timing }: { timing: TaskTiming }) {
  const now = useNow(timing.runningSince ? 1000 : 60_000);
  return (
    <ul className="run-times">
      {timing.runs.map((r, i) => {
        const end = r.active ? now : Date.parse(r.end);
        return (
          <li key={i} className={r.active ? 'running' : ''}>
            <span className="mono">{when(r.start)}</span> → <span className="mono">{r.active ? 'now' : when(r.end)}</span>
            <span className="run-len">{duration((end - Date.parse(r.start)) / 1000, true)}</span>
          </li>
        );
      })}
    </ul>
  );
}
