import type { IncomingMessage, ServerResponse } from 'node:http';
import { CancelTasksRequest } from '@magnet/api-contract';
import type { CancelTasksResponse } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type { TaskCancelRequestedPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { HTTP_NOT_FOUND, fail, readBody, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';
import { parseBody } from './validation.js';

/** Path of the task cancel request. */
export const TASK_CANCEL_PATH = '/v1/tasks:cancel';

/** Dependencies of the task cancel endpoint. */
export interface TaskCancelDeps {
  pool: pg.Pool;
  /** Receives one info line per accepted request; absent logs nothing. */
  logger?: Logger | undefined;
}

const HTTP_ACCEPTED = 202;

const OWNED_SQL = `SELECT DISTINCT payload->>'taskId' AS task_id FROM event_log.event
  WHERE type = 'task.created' AND payload->>'taskId' = ANY($1) AND user_id = $2`;
const INSERT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'task.cancel_requested', $2, now(), $3, 'platform-api', 'user')
  ON CONFLICT DO NOTHING`;

/**
 * Whether a request is the task cancel route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isTaskCancelRoute(method: string | undefined, path: string): boolean {
  return method === 'POST' && path === TASK_CANCEL_PATH;
}

/**
 * Append the request as the event-insert role (the grant lives on `platform_api_room_events`, which
 * nothing inherits). `SET LOCAL` ends with the transaction, so this must be the last statement.
 */
async function recordCancel(
  c: pg.PoolClient,
  userId: string,
  payload: TaskCancelRequestedPayload,
): Promise<void> {
  await c.query('SET LOCAL ROLE platform_api_room_events');
  await c.query(INSERT_SQL, [ulid(), JSON.stringify(payload), userId]);
}

/** Check every task is the caller's, then record one request; a 404 when any is not. */
async function requestCancel(
  c: pg.PoolClient,
  userId: string,
  taskIds: string[],
): Promise<Outcome> {
  const owned = await c.query<{ task_id: string }>(OWNED_SQL, [taskIds, userId]);
  if (owned.rows.length !== taskIds.length) {
    return fail(HTTP_NOT_FOUND, 'not_found', 'task not found');
  }
  await recordCancel(c, userId, { taskIds, reason: 'user' });
  const body: CancelTasksResponse = { task_ids: taskIds };
  return { status: HTTP_ACCEPTED, body };
}

/**
 * Handle POST /v1/tasks:cancel: record, as one task.cancel_requested event, that the caller asked
 * to stop some of their tasks. Repeated ids count once. An unknown task or another user's task
 * makes the whole request a 404 with nothing written. A task that already finished is accepted;
 * agent-runtime ignores it.
 * @param deps - database pool and logger.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param res - response.
 */
export async function handleTaskCancel(
  deps: TaskCancelDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = parseBody(CancelTasksRequest, await readBody(req), res);
  if (body === undefined) return;
  const taskIds = [...new Set(body.task_ids)];
  const out = await withUserContext(deps.pool, userId, (c) => requestCancel(c, userId, taskIds));
  if (out.status === HTTP_ACCEPTED) {
    deps.logger?.info(
      { event: 'task.cancel_requested', taskCount: taskIds.length },
      'task cancel requested',
    );
  }
  send(res, out);
}

/**
 * The task cancel handler for a request, or null when the request is not the route.
 * @param deps - database pool and logger.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 */
export function dispatchTaskCancel(
  deps: TaskCancelDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isTaskCancelRoute(req.method, path) ? handleTaskCancel(deps, userId, req, res) : null;
}
