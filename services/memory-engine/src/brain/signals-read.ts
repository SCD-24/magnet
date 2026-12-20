import type pg from 'pg';
import type { UserRun } from './job-steps.js';
import type { ServedOn, SignalRow } from './signals.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

export const MAX_SIGNALS_PER_USER = 50_000;

const SIGNALS_SQL = `SELECT id, type, task_id, agent_id, occurred_at, payload FROM event_log.event
  WHERE user_id = $1 AND occurred_at > $2 AND occurred_at <= $3
    AND type IN ('approval.decided', 'computer.control_changed', 'task.failed', 'task.feedback')
    AND ($4::timestamptz IS NULL OR occurred_at >= $4)
  ORDER BY occurred_at DESC, id DESC LIMIT $5`;
const SERVED_ON_SQL = `SELECT task_id AS "taskId", lesson_id AS "lessonId",
  served_at AS "servedAt", followed FROM brain.served
  WHERE mode = 'on' AND NOT withheld AND NOT analogy AND served_at > $1`;

const windowStart = (run: UserRun): Date =>
  new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);

export async function readSignalRows(
  c: pg.PoolClient,
  run: UserRun,
  learnFrom: Date | null,
): Promise<SignalRow[]> {
  const params = [run.userId, windowStart(run), run.now, learnFrom, MAX_SIGNALS_PER_USER];
  return (await c.query<SignalRow>(SIGNALS_SQL, params)).rows;
}

export async function readServedOn(c: pg.PoolClient, run: UserRun): Promise<ServedOn[]> {
  return (await c.query<ServedOn>(SERVED_ON_SQL, [windowStart(run)])).rows;
}
