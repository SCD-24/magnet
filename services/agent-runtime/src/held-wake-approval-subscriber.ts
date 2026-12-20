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

export const HELD_WAKE_APPROVAL_CURSOR_NAME = 'held-wake-approval-router';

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

const SELECT_SOURCE = `SELECT id, user_id, payload, type FROM event_log.event
  WHERE id = $1 AND user_id = $2 AND ((type = '${EVENT_TYPES.agentReply}' AND trust = 'untrusted')
    OR (type = '${EVENT_TYPES.roomPauseResumed}' AND trust = 'user' AND source = 'platform-api'))`;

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

async function handleEvent(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  await (isPauseResumed(row) ? handlePauseResumed(deps, row) : handleApprovalDecided(deps, row));
  return true;
}

function abandonEvent(deps: RoutingDeps, row: EventRow, error: unknown): Promise<void> {
  return isPauseResumed(row)
    ? abandonPauseResumed(deps, row, error)
    : abandonApprovalDecided(deps, row, error);
}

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
