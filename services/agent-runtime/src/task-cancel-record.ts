import { lockTaskEnd, withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { ParsedTaskFailedPayload, TaskCancelledPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { closeOpenQuestions } from './question-expiry.js';
import { UNFINISHED_LIST } from './thread-turn.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

const CLOSE_TASK = `UPDATE runtime.task SET status = 'cancelled'
  WHERE id = $1 AND status IN (${UNFINISHED_LIST}) RETURNING id`;

const CLOSE_LOST_FAILED = `UPDATE runtime.task SET status = 'failed'
  WHERE id = $1 AND status IN (${UNFINISHED_LIST}) RETURNING id`;

const CLOSE_LOST_DONE = `UPDATE runtime.task SET status = 'done'
  WHERE id = $1 AND status IN (${UNFINISHED_LIST}) RETURNING id`;

const STEP_END = `SELECT e.id, e.type FROM event_log.event e
  JOIN runtime.task t ON t.id = e.task_id
  WHERE e.task_id = $1 AND COALESCE(t.status, '') NOT IN ('failed', 'cancelled')
    AND ((e.type = $2 AND e.payload->>'via' IS NULL)
      OR (e.type = $3 AND e.payload->>'silent' = 'true'))
  ORDER BY e.type = $2 DESC LIMIT 1`;

const INSERT_CANCELLED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, $2, $3, $4, now(), $5, $6, $7)`;

export interface TaskCancelRecord {
  userId: string;
  taskId: string;
  payload: TaskCancelledPayload;
}

export type TaskCancelOutcome =
  | { kind: 'cancelled' }
  | { kind: 'finished' }
  | { kind: 'replied'; replyEventId: string }
  | { kind: 'silent' };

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
    await closeOpenQuestions(c, newId, { userId, taskId });
    return { kind: 'cancelled' };
  });
}

export interface LostTaskRecord {
  userId: string;
  taskId: string;
  agentId: string;
  threadId?: string;
}

export type LostTaskOutcome = 'failed' | 'done' | 'finished';

async function recordLostFailed(
  c: pg.PoolClient,
  newId: () => string,
  { userId, taskId, agentId, threadId }: LostTaskRecord,
): Promise<LostTaskOutcome> {
  const res = await c.query(CLOSE_LOST_FAILED, [taskId]);
  if (res.rows.length === 0) return 'finished';
  const payload: ParsedTaskFailedPayload = {
    taskId,
    agentId,
    threadId: threadId ?? '',
    error: 'workflow no longer exists in Temporal',
    code: 'unknown',
  };
  const params = [newId(), taskId, EVENT_TYPES.taskFailed, JSON.stringify(payload), userId];
  await c.query(INSERT_CANCELLED, [...params, EVENT_SOURCE, EVENT_TRUST]);
  await closeOpenQuestions(c, newId, { userId, taskId });
  return 'failed';
}

export function closeLostTask(
  pool: pg.Pool,
  newId: () => string,
  record: LostTaskRecord,
): Promise<LostTaskOutcome> {
  return withUserContext(pool, record.userId, async (c) => {
    await lockTaskEnd(c, record.taskId);
    const ended = await committedEnd(c, record.taskId);
    if (ended !== undefined) {
      const done = await c.query(CLOSE_LOST_DONE, [record.taskId]);
      return done.rows.length > 0 ? 'done' : 'finished';
    }
    return recordLostFailed(c, newId, record);
  });
}

export interface TaskCancelActivities {
  recordTaskCancelled(input: TaskCancelRecord): Promise<TaskCancelOutcome>;
}

export function taskCancelActivities(deps: {
  pool: pg.Pool;
  newId?: () => string;
}): TaskCancelActivities {
  const newId = deps.newId ?? ulid;
  return { recordTaskCancelled: (input) => closeCancelledTask(deps.pool, newId, input) };
}
