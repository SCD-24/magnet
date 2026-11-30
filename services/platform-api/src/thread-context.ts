import type { ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import type { ThreadContextUsage } from '@magnet/api-contract';
import { roomPurged, withUserContext } from '@magnet/db';
import type { ModelGateway } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { HTTP_OK, send } from './rooms-http.js';

/** Dependencies of the context usage route. */
export interface ThreadContextDeps {
  pool: pg.Pool;
  /** ModelGateway client for context windows; absent means every window is estimated. */
  models?: Client<typeof ModelGateway> | undefined;
  logger?: Logger | undefined;
}

/** Context window assumed when the catalogue does not give one. */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/**
 * The newest step.model_call of the thread's newest task (side questions left out): the task by
 * event_user_thread_task_created_idx, its call by event_task_id_idx.
 */
const LAST_CALL_SQL = `SELECT m.payload, m.occurred_at FROM (
    SELECT t.task_id FROM event_log.event t
    WHERE t.user_id = $1 AND t.type = 'task.created' AND t.payload->>'threadId' = $2
      AND t.payload->>'side' IS DISTINCT FROM 'true'
    ORDER BY t.user_id DESC, t.payload->>'threadId' DESC, t.id DESC LIMIT 1) k
  CROSS JOIN LATERAL (SELECT e.payload, e.occurred_at FROM event_log.event e
    WHERE e.user_id = $1 AND e.task_id = k.task_id AND e.type = 'step.model_call'
    ORDER BY e.id DESC LIMIT 1) m`;

interface CallRow {
  payload: unknown;
  occurred_at: Date;
}

/** What a step.model_call says about the context: its first call's input and model. */
interface CallUse {
  provider: string | null;
  model: string;
  inputTokens: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const count = (v: unknown): number => (typeof v === 'number' && v >= 0 ? Math.floor(v) : 0);

/**
 * The context use of a step.model_call payload: its callLog[0] (provider, model, input tokens),
 * else, for an event written before the call log, the step's model and input with no provider.
 */
export function callUse(payload: unknown): CallUse | null {
  if (!isRecord(payload)) return null;
  const first: unknown = Array.isArray(payload.callLog) ? payload.callLog[0] : undefined;
  if (isRecord(first) && typeof first.model === 'string') {
    const provider = typeof first.provider === 'string' ? first.provider : null;
    return { provider, model: first.model, inputTokens: count(first.inputTokens) };
  }
  if (typeof payload.model !== 'string') return null;
  return { provider: null, model: payload.model, inputTokens: count(payload.inputTokens) };
}

/** The catalogue context length of provider+model, or undefined when it is unknown. */
async function contextLength(
  deps: ThreadContextDeps,
  userId: string,
  use: CallUse,
): Promise<number | undefined> {
  if (deps.models === undefined || use.provider === null) return undefined;
  try {
    const { models } = await deps.models.listModels({ userId });
    const m = models.find((o) => o.provider === use.provider && o.model === use.model);
    return m !== undefined && m.contextLength > 0 ? m.contextLength : undefined;
  } catch (err) {
    const error = err instanceof Error ? err.name : 'unknown';
    deps.logger?.warn({ event: 'thread.context.models_failed', error }, 'model list failed');
    return undefined;
  }
}

/** The usage of a thread whose newest task has made no model call. */
const noUsage = (): ThreadContextUsage => ({
  inputTokens: 0,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  model: null,
  at: null,
  estimated: true,
});

/** The thread's newest model call; none for a purged room's thread, which is not found. */
async function lastCall(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<CallRow | undefined> {
  if (await roomPurged(c, userId, threadId)) return undefined;
  return (await c.query<CallRow>(LAST_CALL_SQL, [userId, threadId])).rows[0];
}

/** The thread's context usage at its newest task's newest model call. */
async function usageOf(
  deps: ThreadContextDeps,
  userId: string,
  threadId: string,
): Promise<ThreadContextUsage> {
  const row = await withUserContext(deps.pool, userId, (c) => lastCall(c, userId, threadId));
  const use = row === undefined ? null : callUse(row.payload);
  if (row === undefined || use === null) return noUsage();
  const window = await contextLength(deps, userId, use);
  return {
    inputTokens: use.inputTokens,
    contextWindow: window ?? DEFAULT_CONTEXT_WINDOW,
    model: use.model,
    at: row.occurred_at.toISOString(),
    estimated: window === undefined,
  };
}

/**
 * Handle GET /v1/threads/:id/context: the input tokens of the newest model call of the thread's
 * newest task against the model's context window (the catalogue's context length for that
 * provider and model, else 200000 with `estimated: true`). A thread with no task, whose newest
 * task made no model call yet, or that is a purged room, answers 0 tokens. Reads only the caller's events.
 * @param deps - database pool, ModelGateway client and logger.
 * @param userId - authenticated caller.
 * @param threadId - thread ULID (validated by the caller).
 * @param res - response.
 */
export async function getThreadContext(
  deps: ThreadContextDeps,
  userId: string,
  threadId: string,
  res: ServerResponse,
): Promise<void> {
  send(res, { status: HTTP_OK, body: await usageOf(deps, userId, threadId) });
}
