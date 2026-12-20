import type { IncomingMessage, ServerResponse } from 'node:http';
import { taskFeedbackPayloadSchema } from '@magnet/runtime-contracts';
import type { TaskFeedbackPayload } from '@magnet/runtime-contracts';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import {
  HTTP_CONFLICT,
  HTTP_NOT_FOUND,
  HTTP_OK,
  ULID,
  fail,
  invalidBody,
  invalidId,
  readBody,
  send,
} from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

export const TASK_FEEDBACK_PATH = /^\/v1\/tasks\/([^/]+)\/feedback$/;

export interface TaskFeedbackDeps {
  pool: pg.Pool;
}

const BODY_SCHEMA = taskFeedbackPayloadSchema.pick({ verdict: true }).strict();

const TASK_SQL = `SELECT c.payload->>'ownerAgentId' AS agent_id, c.payload->>'threadId' AS thread_id,
    EXISTS (SELECT 1 FROM event_log.event f
      WHERE f.type IN ('task.completed', 'task.failed') AND f.payload->>'taskId' = $1
        AND f.user_id = $2) AS finished
  FROM event_log.event c
  WHERE c.type = 'task.created' AND c.payload->>'taskId' = $1 AND c.user_id = $2
  LIMIT 1`;
const STORED_SQL = `SELECT payload->>'verdict' AS verdict FROM event_log.event
  WHERE type = 'task.feedback' AND payload->>'taskId' = $1 AND user_id = $2`;
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'task.feedback', $4, now(), $5, 'platform-api', 'user')
  ON CONFLICT DO NOTHING`;

interface TaskRow {
  agent_id: string;
  thread_id: string;
  finished: boolean;
}

export function isTaskFeedbackRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && TASK_FEEDBACK_PATH.test(path);
}

const voted = (taskId: string, verdict: string): Outcome => ({
  status: HTTP_OK,
  body: { taskId, verdict },
});
const notFound = (): Outcome => fail(HTTP_NOT_FOUND, 'not_found', 'task not found');
const notFinished = (): Outcome =>
  fail(HTTP_CONFLICT, 'task_not_finished', 'task has not finished', {
    error: 'task_not_finished',
  });

async function recordVote(
  c: pg.PoolClient,
  userId: string,
  payload: TaskFeedbackPayload,
): Promise<boolean> {
  await c.query('SET LOCAL ROLE platform_api_room_events');
  const params = [ulid(), payload.agentId, payload.taskId, JSON.stringify(payload), userId];
  return (await c.query(INSERT_SQL, params)).rowCount !== 0;
}

async function tryVote(
  c: pg.PoolClient,
  userId: string,
  taskId: string,
  verdict: TaskFeedbackPayload['verdict'],
): Promise<Outcome | null> {
  const task = (await c.query<TaskRow>(TASK_SQL, [taskId, userId])).rows[0];
  if (task === undefined) return notFound();
  if (!task.finished) return notFinished();
  const payload = { taskId, threadId: task.thread_id, agentId: task.agent_id, verdict };
  return (await recordVote(c, userId, payload)) ? voted(taskId, verdict) : null;
}

async function storedVote(pool: pg.Pool, userId: string, taskId: string): Promise<Outcome> {
  const rows = await withUserContext(pool, userId, (c) =>
    c.query<{ verdict: string }>(STORED_SQL, [taskId, userId]),
  );
  const stored = rows.rows[0];
  return stored === undefined ? notFound() : voted(taskId, stored.verdict);
}

export async function handleTaskFeedback(
  deps: TaskFeedbackDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const taskId = TASK_FEEDBACK_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(taskId)) return send(res, invalidId('task'));
  const parsed = BODY_SCHEMA.safeParse(await readBody(req));
  if (!parsed.success) return send(res, invalidBody(parsed.error));
  const first = await withUserContext(deps.pool, userId, (c) =>
    tryVote(c, userId, taskId, parsed.data.verdict),
  );
  send(res, first ?? (await storedVote(deps.pool, userId, taskId)));
}

export function dispatchTaskFeedback(
  deps: TaskFeedbackDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isTaskFeedbackRoute(req.method, path)
    ? handleTaskFeedback(deps, userId, req, path, res)
    : null;
}
