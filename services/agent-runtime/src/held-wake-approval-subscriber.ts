import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, agentMessageDroppedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { recordWakeHeld } from './agent-wake.js';
import { guardErrorCode } from './guard-error.js';
import { wakeApprovedMention } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { BATCH_SIZE, createEventSubscriberFromNow } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the held-wake approval router. */
export const HELD_WAKE_APPROVAL_CURSOR_NAME = 'held-wake-approval-router';

/** Only the Policy Guard records approval decisions (system trust, source policy-guard). */
const SELECT_DECISIONS = `SELECT id, user_id, payload FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) AND type = '${EVENT_TYPES.approvalDecided}'
    AND trust = 'system' AND source = 'policy-guard'
  ORDER BY id LIMIT ${String(BATCH_SIZE)}`;

const decidedSchema = z.object({
  approval_id: z.string().min(1),
  approved: z.boolean(),
});

const SELECT_HELD = `SELECT payload FROM event_log.event
  WHERE type = '${EVENT_TYPES.agentMessageDropped}' AND trust = 'system' AND source = 'agent-runtime'
    AND user_id = $1 AND payload->>'reason' = 'taint_held' AND payload->>'approvalId' = $2
  ORDER BY id LIMIT 1`;

const SELECT_REPLY = `SELECT id, user_id, payload FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.agentReply}' AND trust = 'untrusted'`;

/** The room wake held on this approval, if any (most approvals are not for a held wake). */
async function heldWakeOf(
  deps: RoutingDeps,
  userId: string,
  approvalId: string,
): Promise<{ held: AgentMessageDroppedPayload; reply: EventRow } | undefined> {
  return withUserContext(deps.pool, userId, async (c) => {
    const found = await c.query<{ payload: unknown }>(SELECT_HELD, [userId, approvalId]);
    const parsed = agentMessageDroppedPayloadSchema.safeParse(found.rows[0]?.payload);
    if (!parsed.success || parsed.data.messageId === undefined) return undefined;
    const reply = await c.query<EventRow>(SELECT_REPLY, [parsed.data.messageId, userId]);
    const row = reply.rows[0];
    return row === undefined ? undefined : { held: parsed.data, reply: row };
  });
}

/**
 * Deliver a held room wake when its approval is granted: the member is woken exactly once, with
 * the reply's taint. A denial wakes nobody (the taint_held note stays the record).
 * @param deps - routing dependencies.
 * @param row - the approval.decided event.
 */
export async function handleApprovalDecided(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = decidedSchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.approved) return;
  const found = await heldWakeOf(deps, row.user_id, parsed.data.approval_id);
  if (found === undefined) return;
  await wakeApprovedMention(deps, found.reply, found.held);
}

/**
 * Give up on an approval whose re-proposal kept failing at the Guard: log it, note the dropped
 * wake in the room and skip it (the member is never woken, so it fails closed). The note carries
 * no messageId or approvalId: the taint_held note for this member already holds both, and the
 * once-per-recipient check would drop a second one. Throws when it cannot record, so the approval
 * is retried rather than lost.
 * @param deps - routing dependencies.
 * @param row - the approval.decided event.
 * @param error - the Guard failure that exhausted the retries.
 */
export async function abandonApprovalDecided(
  deps: RoutingDeps,
  row: EventRow,
  error: unknown,
): Promise<void> {
  const parsed = decidedSchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.approved) return;
  const found = await heldWakeOf(deps, row.user_id, parsed.data.approval_id);
  if (found === undefined) return;
  const { held } = found;
  const what = { event: 'held_wake.abandoned', eventId: row.id, approvalId: held.approvalId };
  deps.logger.warn(
    { ...what, recipientAgentId: held.recipientAgentId, code: guardErrorCode(error) },
    'approved wake dropped: policy guard unavailable',
  );
  const dropped: AgentMessageDroppedPayload = { ...held, reason: 'guard_unavailable', limit: 0 };
  delete dropped.messageId;
  delete dropped.approvalId;
  await recordWakeHeld(deps, dropped);
}

/**
 * Create the approval.decided subscriber that wakes a room member whose tainted @mention the
 * Guard held for approval. A brand-new cursor starts at "now": earlier decisions are not replayed.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createHeldWakeApprovalSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: HELD_WAKE_APPROVAL_CURSOR_NAME,
    selectSql: SELECT_DECISIONS,
    handle: handleApprovalDecided,
    abandon: abandonApprovalDecided,
  });
}
