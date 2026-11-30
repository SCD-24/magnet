import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, agentMessageDroppedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { returnApprovedAnswer } from './agent-reply-return.js';
import { recordWakeHeld } from './agent-wake.js';
import { guardErrorCode } from './guard-error.js';
import {
  abandonPauseResumed,
  handlePauseResumed,
  isPauseResumed,
  wakeApprovedResume,
} from './room-pause-resume.js';
import { skippingMissingVersion } from './room-pause-replay.js';
import { wakeApprovedMention } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { BATCH_SIZE, createEventSubscriberFromNow } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the held-wake approval router. */
export const HELD_WAKE_APPROVAL_CURSOR_NAME = 'held-wake-approval-router';

/**
 * Only the Policy Guard records approval decisions (system trust, source policy-guard), and only
 * Platform API records a room pause resume (user trust, source platform-api: room-pauses.ts).
 */
const SELECT_EVENTS = `SELECT id, user_id, payload, type FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) AND (
    (type = '${EVENT_TYPES.approvalDecided}' AND trust = 'system' AND source = 'policy-guard')
    OR (type = '${EVENT_TYPES.roomPauseResumed}' AND trust = 'user' AND source = 'platform-api'))
  ORDER BY id LIMIT ${String(BATCH_SIZE)}`;

const decidedSchema = z.object({
  approval_id: z.string().min(1),
  approved: z.boolean(),
});

const SELECT_HELD = `SELECT payload FROM event_log.event
  WHERE type = '${EVENT_TYPES.agentMessageDropped}' AND trust = 'system' AND source = 'agent-runtime'
    AND user_id = $1 AND payload->>'reason' = 'taint_held' AND payload->>'approvalId' = $2
  ORDER BY id LIMIT 1`;

/** The held wake's source: the mentioning reply, or the room pause resume that re-proposed it. */
const SELECT_SOURCE = `SELECT id, user_id, payload, type FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND ((type = '${EVENT_TYPES.agentReply}' AND trust = 'untrusted')
    OR (type = '${EVENT_TYPES.roomPauseResumed}' AND trust = 'user' AND source = 'platform-api'))`;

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
    const reply = await c.query<EventRow>(SELECT_SOURCE, [parsed.data.messageId, userId]);
    const row = reply.rows[0];
    return row === undefined ? undefined : { held: parsed.data, reply: row };
  });
}

/**
 * Deliver a held room wake when its approval is granted: the member is woken exactly once, with
 * the reply's taint. A held answer to a direct agent message is returned to its sender instead
 * (agent-reply-return.ts). A denial wakes nobody (the taint_held note stays the record). A member
 * with no active version is skipped with an alert in the room, never retried: it would hold up
 * this subscriber, which every tenant shares.
 * @param deps - routing dependencies.
 * @param row - the approval.decided event.
 */
export async function handleApprovalDecided(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = decidedSchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.approved) return;
  const found = await heldWakeOf(deps, row.user_id, parsed.data.approval_id);
  if (found === undefined) return;
  if (isPauseResumed(found.reply)) {
    await wakeApprovedResume(deps, found.reply, found.held.recipientAgentId);
    return;
  }
  if (await returnApprovedAnswer(deps, found.reply)) return;
  const skipping = skippingMissingVersion(deps, () => found.held.threadId);
  await wakeApprovedMention(skipping, found.reply, found.held);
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
 * Route one event of this subscriber by its type: a room pause resume, or an approval decision.
 * @returns true: the event is complete, so a replay of it (the cursor lookback re-reads the last
 *   events on every drain) is skipped (skipHandledReplays). A wake refused then is not re-tried
 *   later, when the room, its members or the agent may have changed.
 */
async function handleEvent(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  await (isPauseResumed(row) ? handlePauseResumed(deps, row) : handleApprovalDecided(deps, row));
  return true;
}

/** Give up on one event of this subscriber; see the type's own abandon. */
function abandonEvent(deps: RoutingDeps, row: EventRow, error: unknown): Promise<void> {
  return isPauseResumed(row)
    ? abandonPauseResumed(deps, row, error)
    : abandonApprovalDecided(deps, row, error);
}

/**
 * Create the subscriber that wakes room members held for the user: one whose tainted @mention the
 * Guard held, once its approval is granted, and the agents a room pause held at the hop limit,
 * once the user resumes the pause (room-pause-resume.ts). A brand-new cursor starts at "now":
 * earlier events are not replayed.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createHeldWakeApprovalSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: HELD_WAKE_APPROVAL_CURSOR_NAME,
    selectSql: SELECT_EVENTS,
    types: [EVENT_TYPES.approvalDecided, EVENT_TYPES.roomPauseResumed],
    handle: handleEvent,
    abandon: abandonEvent,
    skipHandledReplays: true,
  });
}
