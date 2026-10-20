import { EVENT_TYPES, agentMessageDroppedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

const INSERT_DROPPED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

const SELECT_DROPPED = `SELECT 1 FROM event_log.event
  WHERE type = $1 AND payload->>'messageId' = $2
    AND ($3::text IS NULL OR payload->>'recipientAgentId' = $3) LIMIT 1`;

/** Reasons of a wake the Guard did not clear (or could not be asked): recorded per recipient. */
const HELD_REASONS: ReadonlySet<string> = new Set([
  'taint_held',
  'guard_denied',
  'guard_unavailable',
]);

/** The part of the service logger the cap paths use. */
export interface CapLogger {
  warn(obj: object, msg: string): void;
}

/**
 * Append an agent.message.dropped event (system trust, source agent-runtime) on the caller's
 * RLS-scoped transaction. A delivery drop is recorded once per message (a held wake: once per message and recipient): reprocessing the same
 * agent.message event writes nothing more. The payload never carries the message text.
 * @param client - client inside withUserContext for payload.userId.
 * @param newId - event id generator.
 * @param payload - what was refused or dropped, and why.
 */
export async function recordDropped(
  client: pg.PoolClient,
  newId: () => string,
  payload: AgentMessageDroppedPayload,
): Promise<void> {
  const body = agentMessageDroppedPayloadSchema.parse(payload);
  const type = EVENT_TYPES.agentMessageDropped;
  if (body.messageId !== undefined) {
    // A held wake is per recipient: one reply can mention several agents, each shown its own note.
    const held = HELD_REASONS.has(body.reason);
    const recipient = held ? (body.recipientAgentId ?? null) : null;
    const seen = await client.query(SELECT_DROPPED, [type, body.messageId, recipient]);
    if (seen.rows.length > 0) return;
  }
  await client.query(INSERT_DROPPED, [
    ...[newId(), body.senderAgentId, body.senderTaskId, type, JSON.stringify(body)],
    ...[body.userId, EVENT_SOURCE, EVENT_TRUST],
  ]);
}

/**
 * Log a capped message as a structured agent_message.capped warning (ids and counts only).
 * @param logger - service logger; nothing is logged when undefined.
 * @param payload - what was refused or dropped, and why.
 */
export function logCapped(
  logger: CapLogger | undefined,
  payload: AgentMessageDroppedPayload,
): void {
  logger?.warn({ event: 'agent_message.capped', ...payload }, 'agent message capped');
}
