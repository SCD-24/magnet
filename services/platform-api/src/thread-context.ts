import type { ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import type { ThreadContextUsage } from '@magnet/api-contract';
import { roomPurged, withUserContext } from '@magnet/db';
import type { ModelGateway } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { HTTP_OK, send } from './rooms-http.js';

export interface ThreadContextDeps {
  pool: pg.Pool;
  models?: Client<typeof ModelGateway> | undefined;
  logger?: Logger | undefined;
}

export const DEFAULT_CONTEXT_WINDOW = 200_000;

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

interface CallUse {
  provider: string | null;
  model: string;
  inputTokens: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const count = (v: unknown): number => (typeof v === 'number' && v >= 0 ? Math.floor(v) : 0);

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

const noUsage = (): ThreadContextUsage => ({
  inputTokens: 0,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  model: null,
  at: null,
  estimated: true,
});

async function lastCall(
  c: pg.PoolClient,
  userId: string,
  threadId: string,
): Promise<CallRow | undefined> {
  if (await roomPurged(c, userId, threadId)) return undefined;
  return (await c.query<CallRow>(LAST_CALL_SQL, [userId, threadId])).rows[0];
}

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

export async function getThreadContext(
  deps: ThreadContextDeps,
  userId: string,
  threadId: string,
  res: ServerResponse,
): Promise<void> {
  send(res, { status: HTTP_OK, body: await usageOf(deps, userId, threadId) });
}
