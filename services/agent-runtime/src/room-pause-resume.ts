import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { alreadyWoken, recordWakeHeld, wakeAgent } from './agent-wake.js';
import type { AgentWake } from './agent-wake.js';
import { forEachConcurrently } from './concurrently.js';
import { guardErrorCode } from './guard-error.js';
import {
  abandonHeldWakes,
  replayHeldWakes,
  skippingMissingVersion,
  userPauseOf,
} from './room-pause-replay.js';
import {
  clearedByGuard,
  droppedPayload,
  parentOf,
  replySchema,
  staleCheckOf,
  wakeWithHandle,
} from './room-reply-subscriber.js';
import type { Reply, Target } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';

const resumedSchema = z.object({
  threadId: z.string().min(1),
  correlationId: z.string().min(1),
  resumedAgentIds: z.array(z.string().min(1)),
});
type Resume = z.infer<typeof resumedSchema>;

const SELECT_MENTION = `SELECT r.id, r.user_id, r.payload FROM event_log.event d
  JOIN event_log.event r ON r.id = d.payload->>'messageId' AND r.user_id = d.user_id
    AND r.type = '${EVENT_TYPES.agentReply}' AND r.trust = 'untrusted'
  WHERE d.type = '${EVENT_TYPES.agentMessageDropped}' AND d.trust = 'system'
    AND d.source = 'agent-runtime' AND d.user_id = $1
    AND d.payload->>'reason' IN ('hop_limit', 'wake_limit')
    AND d.payload->>'threadId' = $2 AND d.payload->>'correlationId' = $3
    AND (d.payload->>'recipientAgentId' = $4 OR d.payload->'heldAgentIds' @> jsonb_build_array($4::text))
  ORDER BY d.id DESC LIMIT 1`;

interface HeldMention {
  replyRow: EventRow;
  reply: Reply;
}

export function isPauseResumed(row: EventRow): boolean {
  return (row as EventRow & { type?: unknown }).type === EVENT_TYPES.roomPauseResumed;
}

function resumeOf(deps: RoutingDeps, row: EventRow): Resume | undefined {
  const parsed = resumedSchema.safeParse(row.payload);
  if (parsed.success) return parsed.data;
  deps.logger.warn({ event: 'room.pause_resume_invalid', eventId: row.id }, 'invalid resume event');
  return undefined;
}

async function heldMentionOf(
  deps: RoutingDeps,
  row: EventRow,
  resume: Resume,
  agentId: string,
): Promise<HeldMention | undefined> {
  const params = [row.user_id, resume.threadId, resume.correlationId, agentId];
  const found = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query<EventRow>(SELECT_MENTION, params),
  );
  const replyRow = found.rows[0];
  const parsed = replySchema.safeParse(replyRow?.payload);
  return replyRow === undefined || !parsed.success ? undefined : { replyRow, reply: parsed.data };
}

function skip(deps: RoutingDeps, row: EventRow, recipientAgentId: string, check: string): void {
  const what = { event: 'room.pause_resume_skipped', eventId: row.id, recipientAgentId, check };
  deps.logger.warn(what, 'resumed agent not woken');
}

function targetOf(row: EventRow, agentId: string): Target {
  return { agentId, hop: 0, correlationId: row.id };
}

function withReplyWakeCap(wake: AgentWake, replyId: string): AgentWake {
  if (wake.wakeCap === undefined) return wake;
  return {
    ...wake,
    wakeCap: { ...wake.wakeCap, dropped: { ...wake.wakeCap.dropped, messageId: replyId } },
  };
}

async function resumeAgent(
  deps: RoutingDeps,
  row: EventRow,
  resume: Resume,
  agentId: string,
): Promise<void> {
  const held = await heldMentionOf(deps, row, resume, agentId);
  if (held === undefined) return skip(deps, row, agentId, 'reply_not_found');
  const check = await staleCheckOf(deps, row, held.reply, agentId);
  if (check !== undefined) return skip(deps, row, agentId, check);
  const parent = await parentOf(deps, held.replyRow, held.reply);
  if (parent === undefined) return skip(deps, row, agentId, 'sender_task_gone');
  const target = targetOf(row, agentId);
  if (!(await clearedByGuard(deps, row, held.reply, target, parent.definitionVersion))) return;
  const wake = await wakeWithHandle(deps, row, held.reply, target);
  await wakeAgent(deps, withReplyWakeCap(wake, held.replyRow.id));
}

export async function resumeLoopGuard(deps: RoutingDeps, row: EventRow): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined) return;
  const skipping = skippingMissingVersion(deps, () => resume.threadId);
  await forEachConcurrently(resume.resumedAgentIds, (agentId) =>
    resumeAgent(skipping, row, resume, agentId),
  );
}

export async function handlePauseResumed(deps: RoutingDeps, row: EventRow): Promise<void> {
  const pauseId = await userPauseOf(deps, row);
  if (pauseId !== undefined) return replayHeldWakes(deps, row, pauseId);
  return resumeLoopGuard(deps, row);
}

export async function wakeApprovedResume(
  deps: RoutingDeps,
  row: EventRow,
  agentId: string,
): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined || !resume.resumedAgentIds.includes(agentId)) return;
  const skipping = skippingMissingVersion(deps, () => resume.threadId);
  await resumeAgent(skipping, row, resume, agentId);
}

export async function abandonLoopGuard(
  deps: RoutingDeps,
  row: EventRow,
  error: unknown,
): Promise<void> {
  const resume = resumeOf(deps, row);
  if (resume === undefined) return;
  const what = {
    event: 'room.pause_resume_abandoned',
    eventId: row.id,
    code: guardErrorCode(error),
  };
  deps.logger.warn(what, 'resumed wakes dropped: policy guard unavailable');
  await forEachConcurrently(resume.resumedAgentIds, async (agentId) => {
    if (await alreadyWoken(deps, row, agentId)) return;
    const held = await heldMentionOf(deps, row, resume, agentId);
    if (held === undefined) return;
    const why = { reason: 'guard_unavailable' as const, limit: 0 };
    await recordWakeHeld(deps, droppedPayload(row, held.reply, targetOf(row, agentId), why));
  });
}

export async function abandonPauseResumed(
  deps: RoutingDeps,
  row: EventRow,
  error: unknown,
): Promise<void> {
  const pauseId = await userPauseOf(deps, row);
  if (pauseId !== undefined) return abandonHeldWakes(deps, row, pauseId, error);
  return abandonLoopGuard(deps, row, error);
}
