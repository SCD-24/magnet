import { lockTaskEnd, withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { TaskCancelledPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { closeOpenQuestions } from './question-expiry.js';
import { UNFINISHED_LIST } from './thread-turn.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

/** Cancel a task; returns a row only when it was still unfinished. */
const CLOSE_TASK = `UPDATE runtime.task SET status = 'cancelled'
  WHERE id = $1 AND status IN (${UNFINISHED_LIST}) RETURNING id`;

/**
 * The end a task's step already committed ($1 task): its own agent.reply ($2), else a room turn's
 * silent step.model_call ($3). A message the task posted to a room on its way is an agent.reply
 * with `via` set: it is not the task's answer (AgentReplyPayload.via). A task that failed or was
 * cancelled meanwhile has none to finish.
 */
const STEP_END = `SELECT e.id, e.type FROM event_log.event e
  JOIN runtime.task t ON t.id = e.task_id
  WHERE e.task_id = $1 AND COALESCE(t.status, '') NOT IN ('failed', 'cancelled')
    AND ((e.type = $2 AND e.payload->>'via' IS NULL)
      OR (e.type = $3 AND e.payload->>'silent' = 'true'))
  ORDER BY e.type = $2 DESC LIMIT 1`;

const INSERT_CANCELLED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, $2, $3, $4, now(), $5, $6, $7)`;

/** What a user cancel records on a task. */
export interface TaskCancelRecord {
  userId: string;
  taskId: string;
  payload: TaskCancelledPayload;
}

/**
 * What a user cancel did to a task: `cancelled` (recorded here); `finished` (it had already ended,
 * nothing changed); `replied` or `silent` (its step committed its end before the cancel, which is
 * then a no-op: the task is to finish normally with that end).
 */
export type TaskCancelOutcome =
  | { kind: 'cancelled' }
  | { kind: 'finished' }
  | { kind: 'replied'; replyEventId: string }
  | { kind: 'silent' };

/** The end the task's step committed, read under the task's end lock; undefined when none. */
async function committedEnd(
  client: pg.PoolClient,
  taskId: string,
): Promise<TaskCancelOutcome | undefined> {
  const params = [taskId, EVENT_TYPES.agentReply, EVENT_TYPES.stepModelCall];
  const end = await client.query<{ id: string; type: string }>(STEP_END, params);
  const row = end.rows[0];
  if (row === undefined) return undefined;
  return row.type === EVENT_TYPES.agentReply
    ? { kind: 'replied', replyEventId: row.id }
    : { kind: 'silent' };
}

/**
 * Set a still-unfinished task to 'cancelled' and append task.cancelled, in one transaction that
 * first takes the task's end lock (the agent worker's final write takes it too), so a reply and a
 * cancel never overlap and whichever commits first wins. A task whose step already committed its
 * end, or that already finished (done, failed, cancelled), is left as it is and gets no event.
 * @param pool - database pool.
 * @param newId - event id generator.
 * @param record - the user, task and task.cancelled payload.
 * @returns what the cancel did to the task.
 */
export function closeCancelledTask(
  pool: pg.Pool,
  newId: () => string,
  { userId, taskId, payload }: TaskCancelRecord,
): Promise<TaskCancelOutcome> {
  return withUserContext(pool, userId, async (c) => {
    await lockTaskEnd(c, taskId);
    const ended = await committedEnd(c, taskId);
    if (ended !== undefined) return ended;
    const res = await c.query(CLOSE_TASK, [taskId]);
    if (res.rows.length === 0) return { kind: 'finished' };
    const params = [newId(), taskId, EVENT_TYPES.taskCancelled, JSON.stringify(payload), userId];
    await c.query(INSERT_CANCELLED, [...params, EVENT_SOURCE, EVENT_TRUST]);
    // A question the task still waits on can no longer be answered: close its card (#973).
    await closeOpenQuestions(c, newId, { userId, taskId });
    return { kind: 'cancelled' };
  });
}

/** The cancel-recording activity served on the agent-runtime task queue. */
export interface TaskCancelActivities {
  /** Record a user cancel on a still-unfinished task; says what it did. */
  recordTaskCancelled(input: TaskCancelRecord): Promise<TaskCancelOutcome>;
}

/**
 * Create the cancel-recording activity.
 * @param deps - pool and optional event id generator.
 * @returns the activity implementations.
 */
export function taskCancelActivities(deps: {
  pool: pg.Pool;
  newId?: () => string;
}): TaskCancelActivities {
  const newId = deps.newId ?? ulid;
  return { recordTaskCancelled: (input) => closeCancelledTask(deps.pool, newId, input) };
}
