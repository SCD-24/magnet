import type { BrainHealthComparison, BrainStats } from '@magnet/api-contract';

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const PERCENT = 100;

/**
 * Plain-words length of a time.
 * @param ms - milliseconds, zero or more.
 * @returns "0 m", "under 1 m", "45 m", "2 h" or "1 h 5 m".
 */
export function formatDuration(ms: number): string {
  if (ms <= 0) return '0 m';
  if (ms < MS_PER_MINUTE) return 'under 1 m';
  const total = Math.floor(ms / MS_PER_MINUTE);
  const hours = Math.floor(total / MINUTES_PER_HOUR);
  const minutes = total % MINUTES_PER_HOUR;
  if (hours === 0) return `${minutes} m`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} m`;
}

function share(label: string, tasks: number, bad: number): string {
  if (tasks === 0) return `${label}: no tasks yet.`;
  const percent = Math.round((bad / tasks) * PERCENT);
  return `${label}: ${bad} of ${tasks} (${percent}%) went badly.`;
}

function Health({ health }: { health: BrainHealthComparison }) {
  if (health.with_lesson_tasks === 0 && health.without_lesson_tasks === 0) {
    return <p className="system-description">No tasks to compare yet.</p>;
  }
  return (
    <>
      <p className="system-description">
        {share('Tasks with a lesson', health.with_lesson_tasks, health.with_lesson_bad)}
      </p>
      <p className="system-description">
        {share('Tasks without a lesson', health.without_lesson_tasks, health.without_lesson_bad)}
      </p>
    </>
  );
}

/**
 * What the lessons saved so far and how tasks with and without a lesson went. Each part shows
 * only when the server sent it; nothing shows unless the brain is on.
 * @param props - the stats and whether any brain mode is on.
 * @returns the totals, or nothing.
 */
export function BrainTotals({ stats, enabled }: { stats: BrainStats; enabled: boolean }) {
  const { failures_avoided: avoided, time_saved_ms: saved, health } = stats;
  if (!enabled || (avoided === undefined && saved === undefined && health === undefined)) {
    return null;
  }
  return (
    <>
      {avoided !== undefined && <p className="system-description">Failures avoided: {avoided}</p>}
      {saved !== undefined && (
        <p className="system-description">Time saved: {formatDuration(saved)}</p>
      )}
      {health !== undefined && <Health health={health} />}
    </>
  );
}
