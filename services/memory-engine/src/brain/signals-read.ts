/**
 * Reads behind the correctness signals (signals.ts): the user's signal events, as
 * memory_engine_reader, and the served rows of mode on, as brain_writer. Both under the user's
 * row-level security, over the base-rate window.
 */
import type pg from 'pg';
import type { UserRun } from './job-steps.js';
import type { ServedOn, SignalRow } from './signals.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

/** Most signal events read per user per run, newest first. */
export const MAX_SIGNALS_PER_USER = 50_000;

const SIGNALS_SQL = `SELECT id, type, task_id, agent_id, occurred_at, payload FROM event_log.event
  WHERE user_id = $1 AND occurred_at > $2 AND occurred_at <= $3
    AND type IN ('approval.decided', 'computer.control_changed', 'task.failed', 'task.feedback')
    AND ($4::timestamptz IS NULL OR occurred_at >= $4)
  ORDER BY occurred_at DESC, id DESC LIMIT $5`;
// Withheld rows never reached the agent, and shadow rows were never shown, so neither is judged.
// Analogy rows offered another program's lesson, so a bad task after one says nothing of it.
const SERVED_ON_SQL = `SELECT task_id AS "taskId", lesson_id AS "lessonId",
  served_at AS "servedAt", followed FROM brain.served
  WHERE mode = 'on' AND NOT withheld AND NOT analogy AND served_at > $1`;

const windowStart = (run: UserRun): Date =>
  new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);

/**
 * The user's signal events in the window (from learnFrom on, when set).
 * @param c - client inside the user's transaction, as memory_engine_reader.
 * @param run - the user and time of the run.
 * @param learnFrom - the user's start-over time, or null.
 * @returns the rows, newest first.
 */
export async function readSignalRows(
  c: pg.PoolClient,
  run: UserRun,
  learnFrom: Date | null,
): Promise<SignalRow[]> {
  const params = [run.userId, windowStart(run), run.now, learnFrom, MAX_SIGNALS_PER_USER];
  return (await c.query<SignalRow>(SIGNALS_SQL, params)).rows;
}

/**
 * The user's served rows of mode on in the window that reached the agent.
 * @param c - client inside the user's transaction, as brain_writer.
 * @param run - the user and time of the run.
 * @returns the rows.
 */
export async function readServedOn(c: pg.PoolClient, run: UserRun): Promise<ServedOn[]> {
  return (await c.query<ServedOn>(SERVED_ON_SQL, [windowStart(run)])).rows;
}
