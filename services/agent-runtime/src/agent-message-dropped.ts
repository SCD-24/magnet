import { EVENT_TYPES, agentMessageDroppedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

const INSERT_DROPPED = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

// One pause record per chain, triggering message AND recipient (thread, correlation, reason,
// messageId, recipientAgentId; a missing messageId or recipient counts as ''): the unique partial
// index agent_message_pause_uq (db/migrations/0055); the inference below repeats its five
// expressions, in order, and its predicate. hop_limit is one row per reply naming every held agent;
// wake_limit is one row per held recipient because the wake cap is checked per wake.
const INSERT_PAUSE = `${INSERT_DROPPED}
  ON CONFLICT ((coalesce(payload->>'threadId', '')), (payload->>'correlationId'), (payload->>'reason'),
     (coalesce(payload->>'messageId', '')), (coalesce(payload->>'recipientAgentId', '')))
  WHERE type = 'agent.message.dropped'
    AND payload->>'reason' IN ('hop_limit', 'wake_limit')
    AND payload->>'correlationId' IS NOT NULL
  DO NOTHING`;

const SELECT_DROPPED = `SELECT 1 FROM event_log.event
  WHERE type = $1 AND payload->>'messageId' = $2
    AND ($3::text IS NULL OR payload->>'recipientAgentId' = $3) LIMIT 1`;

/** Reasons of a wake that did not run (the Guard did not clear it, could not be asked, the recipient has no version, it is still busy with an earlier wake for the item, or it has no work_item tool): recorded per recipient. */
const HELD_REASONS: ReadonlySet<string> = new Set([
  'taint_held',
  'guard_denied',
  'guard_unavailable',
  'no_active_version',
  'wake_coalesced',
  'recipient_opted_out',
]);

/** Reasons that pause a conversation: recorded once per chain, triggering message and recipient (hop_limit: one row per reply; wake_limit: one per held recipient). */
const PAUSE_REASONS: ReadonlySet<string> = new Set(['hop_limit', 'wake_limit']);

/** The part of the service logger the cap paths use. */
export interface CapLogger {
  warn(obj: object, msg: string): void;
}

/**
 * Append an agent.message.dropped event (system trust, source agent-runtime) on the caller's
 * RLS-scoped transaction. A hop_limit/wake_limit drop with a correlation id is one atomic
 * INSERT ... ON CONFLICT DO NOTHING against the pause unique index: once per chain, triggering
 * message and recipient (thread, correlation, reason, messageId, recipientAgentId; a drop without
 * a messageId once per chain and recipient), however many callers race. A hop_limit row names every
 * held agent of the reply; a wake_limit row is one per held recipient (the cap is checked per wake). Any other delivery drop is recorded once per message (a
 * held wake: once per message and recipient). The payload never carries the message text.
 * @param client - client inside withUserContext for payload.userId.
 * @param newId - event id generator.
 * @param payload - what was refused or dropped, and why.
 * @returns whether a row was inserted (false: an equal drop was already recorded).
 */
export async function recordDropped(
  client: pg.PoolClient,
  newId: () => string,
  payload: AgentMessageDroppedPayload,
): Promise<boolean> {
  const body = agentMessageDroppedPayloadSchema.parse(payload);
  const type = EVENT_TYPES.agentMessageDropped;
  const pause = PAUSE_REASONS.has(body.reason) && body.correlationId !== undefined;
  if (!pause && body.messageId !== undefined) {
    // A held wake is per recipient: one reply can mention several agents, each shown its own note.
    const held = HELD_REASONS.has(body.reason);
    const recipient = held ? (body.recipientAgentId ?? null) : null;
    const seen = await client.query(SELECT_DROPPED, [type, body.messageId, recipient]);
    if (seen.rows.length > 0) return false;
  }
  const res = await client.query(pause ? INSERT_PAUSE : INSERT_DROPPED, [
    ...[newId(), body.senderAgentId, body.senderTaskId, type, JSON.stringify(body)],
    ...[body.userId, EVENT_SOURCE, EVENT_TRUST],
  ]);
  return (res.rowCount ?? 1) > 0;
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
