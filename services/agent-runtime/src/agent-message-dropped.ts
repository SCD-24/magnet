import { EVENT_TYPES, agentMessageDroppedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

const INSERT_DROPPED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

const INSERT_PAUSE = `${INSERT_DROPPED}
  ON CONFLICT ((coalesce(payload->>'threadId', '')), (payload->>'correlationId'), (payload->>'reason'),
     (coalesce(payload->>'messageId', '')), (coalesce(payload->>'recipientAgentId', '')))
  WHERE type = 'agent.message.dropped'
    AND payload->>'reason' IN ('hop_limit', 'wake_limit')
    AND payload->>'correlationId' IS NOT NULL
  DO NOTHING`;

const SELECT_DROPPED = `SELECT 1 FROM event_log.event
  WHERE type = $1 AND payload->>'messageId' = $2
    AND ($3::text IS NULL OR payload->>'recipientAgentId' = $3)
    AND (payload->>'reason' <> 'taint_held'
      OR ($4::text = 'taint_held' AND ($5::text IS NULL OR payload->>'approvalId' = $5)))
  LIMIT 1`;

const HELD_REASONS: ReadonlySet<string> = new Set([
  'taint_held',
  'guard_denied',
  'guard_unavailable',
  'no_active_version',
  'wake_coalesced',
  'recipient_opted_out',
]);

const PAUSE_REASONS: ReadonlySet<string> = new Set(['hop_limit', 'wake_limit']);

export interface CapLogger {
  warn(obj: object, msg: string): void;
}

async function seenDropped(
  client: pg.PoolClient,
  type: string,
  body: AgentMessageDroppedPayload,
): Promise<boolean> {
  const recipient = HELD_REASONS.has(body.reason) ? (body.recipientAgentId ?? null) : null;
  const approvalId = body.reason === 'taint_held' ? (body.approvalId ?? null) : null;
  const seen = await client.query(SELECT_DROPPED, [
    type,
    body.messageId,
    recipient,
    body.reason,
    approvalId,
  ]);
  return seen.rows.length > 0;
}

export async function recordDropped(
  client: pg.PoolClient,
  newId: () => string,
  payload: AgentMessageDroppedPayload,
): Promise<boolean> {
  const body = agentMessageDroppedPayloadSchema.parse(payload);
  const type = EVENT_TYPES.agentMessageDropped;
  const pause = PAUSE_REASONS.has(body.reason) && body.correlationId !== undefined;
  if (!pause && body.messageId !== undefined && (await seenDropped(client, type, body))) {
    return false;
  }
  const res = await client.query(pause ? INSERT_PAUSE : INSERT_DROPPED, [
    ...[newId(), body.senderAgentId, body.senderTaskId, type, JSON.stringify(body)],
    ...[body.userId, EVENT_SOURCE, EVENT_TRUST],
  ]);
  return (res.rowCount ?? 1) > 0;
}

export function logCapped(
  logger: CapLogger | undefined,
  payload: AgentMessageDroppedPayload,
): void {
  logger?.warn({ event: 'agent_message.capped', ...payload }, 'agent message capped');
}
