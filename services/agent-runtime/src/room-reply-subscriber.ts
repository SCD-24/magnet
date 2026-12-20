import { withUserContext } from '@magnet/db';
import {
  AGENT_REPLY_VIA_ROOM_POST,
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  effectiveRoomHops,
  originField,
  originFieldSchema,
} from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import { z } from 'zod';
import { attachmentsInput, attachmentsOfChain } from './attachment-chain.js';
import { deriveRequestId } from './agent-message-recipients.js';
import {
  alreadyWoken,
  guardAgentWakeClosed,
  recordWakeHeld,
  senderHandleOf,
  wakeAgent,
} from './agent-wake.js';
import type { AgentWake, WakeVerdict } from './agent-wake.js';
import { forEachConcurrently } from './concurrently.js';
import { alertsOf } from './guard-error.js';
import { heldWakeStale } from './room-held-wake-stale.js';
import { heldBeforeAsking } from './room-pause-state.js';
import { loadRoom, resolveReplyTargets } from './room-routing.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

export { staleCheckOf } from './room-held-wake-stale.js';

export const ROOM_REPLY_CURSOR_NAME = 'room-reply-router';

const SELECT_REPLIES = selectEventsSql(EVENT_TYPES.agentReply, 'untrusted');

export const replySchema = z.object({
  taskId: z.string().min(1),
  threadId: z.string().min(1),
  agentId: z.string().min(1),
  text: z.string(),
  taint: z.array(z.string()).optional(),
  origin: originFieldSchema.optional(),
  side: z.boolean().optional(),
  via: z.enum([AGENT_REPLY_VIA_ROOM_POST, AGENT_REPLY_VIA_ROUTINE_DELIVERY]).optional(),
});
export type Reply = z.infer<typeof replySchema>;

const SELECT_PARENT = `SELECT hop, correlation_id, definition_version FROM runtime.task
  WHERE id = $1 AND owner_agent_id = $2`;

interface Parent {
  hop: number;
  correlationId: string;
  definitionVersion: string;
}

export async function parentOf(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
): Promise<Parent | undefined> {
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const res = await c.query<{
      hop: number;
      correlation_id: string | null;
      definition_version: number | null;
    }>(SELECT_PARENT, [...[reply.taskId, reply.agentId]]);
    const parent = res.rows[0];
    if (parent === undefined) return undefined;
    return {
      hop: parent.hop,
      correlationId: parent.correlation_id ?? row.id,
      definitionVersion:
        parent.definition_version === null ? '' : String(parent.definition_version),
    };
  });
}

export function droppedPayload(
  row: EventRow,
  reply: Reply,
  target: Target,
  why: { reason: AgentMessageDroppedPayload['reason']; limit: number; approvalId?: string },
): AgentMessageDroppedPayload {
  const held = why.reason === 'wake_limit' ? { heldAgentIds: [target.agentId] } : {};
  return {
    ...{ reason: why.reason, stage: 'delivery', userId: row.user_id, messageId: row.id },
    ...{ senderAgentId: reply.agentId, recipientAgentId: target.agentId },
    ...{ senderTaskId: reply.taskId, correlationId: target.correlationId },
    threadId: reply.threadId,
    ...{ hop: target.hop, limit: why.limit },
    ...(why.approvalId === undefined ? {} : { approvalId: why.approvalId }),
    ...held,
  };
}

export interface Target {
  agentId: string;
  hop: number;
  correlationId: string;
}

export function wakeOf(
  row: EventRow,
  reply: Reply,
  target: Target,
  opts: { maxWakes: number; senderHandle?: string },
): AgentWake {
  const { agentId, hop, correlationId } = target;
  const maxWakes = opts.maxWakes;
  const wakeLimit = { reason: 'wake_limit' as const, limit: maxWakes };
  return {
    ...{ via: 'mention', row, hop, correlationId, recipientAgentId: agentId },
    ...{ senderAgentId: reply.agentId, threadId: reply.threadId, text: reply.text },
    senderTaskId: reply.taskId,
    senderHandle: opts.senderHandle,
    taint: reply.taint ?? [],
    ...originField(reply.origin),
    wakeCap: { limit: maxWakes, dropped: droppedPayload(row, reply, target, wakeLimit) },
    skipIfArchived: true,
  };
}

export async function wakeWithHandle(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
): Promise<AgentWake> {
  const limits = deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS;
  const senderHandle = await senderHandleOf(deps, row, reply.agentId);
  const wake = wakeOf(row, reply, target, {
    maxWakes: limits.maxWakesPerCorrelation,
    senderHandle,
  });
  const attachments = await attachmentsOfChain(deps, row.user_id, target.correlationId);
  return { ...wake, ...attachmentsInput(attachments) };
}

type HeldVerdict = Extract<WakeVerdict, { allowed: false }>;

async function holdMention(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  verdict: HeldVerdict,
): Promise<void> {
  const { reason } = verdict;
  const approvalId = reason === 'taint_held' ? verdict.outcome?.approvalId : undefined;
  const why = { reason, limit: 0, ...(approvalId ? { approvalId } : {}) };
  await recordWakeHeld(deps, droppedPayload(row, reply, target, why));
}

function proposeWake(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  definitionVersion: string,
): Promise<WakeVerdict> {
  return guardAgentWakeClosed(
    deps.guard,
    {
      ...{ userId: row.user_id, senderAgentId: reply.agentId, senderTaskId: reply.taskId },
      ...{ requestId: deriveRequestId(row.id, target.agentId), recipientId: target.agentId },
      ...{ definitionVersion, taint: reply.taint ?? [], text: reply.text },
    },
    deps.logger,
    alertsOf(deps),
  );
}

export async function clearedByGuard(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  definitionVersion: string,
): Promise<boolean> {
  if (deps.replayHeld?.(row, target.agentId) === false) return false;
  if (await alreadyWoken(deps, row, target.agentId)) return true;
  const wake = { userId: row.user_id, sourceEventId: row.id, agentId: target.agentId };
  if (await heldBeforeAsking(deps, wake, () => reply.threadId)) return false;
  const verdict = await proposeWake(deps, row, reply, target, definitionVersion);
  if (!verdict.allowed) await holdMention(deps, row, reply, target, verdict);
  return verdict.allowed;
}

function roomHopLimit(deps: RoutingDeps, agentCount: number): number {
  const maxHops = (deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  return effectiveRoomHops(maxHops, agentCount);
}

async function wakeMember(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  room: { definitionVersion: string; agentCount: number },
): Promise<void> {
  const hopLimit = roomHopLimit(deps, room.agentCount);
  if (target.hop > hopLimit) {
    const hop = { reason: 'hop_limit' as const, limit: hopLimit };
    await recordWakeHeld(deps, droppedPayload(row, reply, target, hop));
    return;
  }
  if (!(await clearedByGuard(deps, row, reply, target, room.definitionVersion))) return;
  await wakeAgent(deps, await wakeWithHandle(deps, row, reply, target));
}

async function mentionedMembers(
  deps: RoutingDeps,
  row: EventRow,
): Promise<
  { reply: Reply; targets: Target[]; definitionVersion: string; agentCount: number } | undefined
> {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.text.includes('@')) return undefined;
  const reply = parsed.data;
  if (reply.via === AGENT_REPLY_VIA_ROUTINE_DELIVERY || reply.side === true) return undefined;
  const room = await loadRoom(deps, row.user_id, reply.threadId);
  const parent = room === undefined ? undefined : await parentOf(deps, row, reply);
  if (room === undefined || parent === undefined) return undefined;
  const lookup = (handle: string): Promise<string | undefined> =>
    orSkip(deps.agents.resolveHandle({ userId: row.user_id, handle }));
  const text = { senderAgentId: reply.agentId, text: reply.text };
  const ctx = { room, eventId: row.id };
  const ids = await resolveReplyTargets(deps, row.user_id, text, ctx, lookup);
  const { hop, correlationId, definitionVersion } = parent;
  const targets = ids.map((agentId) => ({ agentId, hop: hop + 1, correlationId }));
  return { reply, targets, definitionVersion, agentCount: room.members.length };
}

export async function handleReply(deps: RoutingDeps, row: EventRow): Promise<void> {
  const found = await mentionedMembers(deps, row);
  if (found === undefined) return;
  const { reply, targets, definitionVersion, agentCount } = found;
  const maxHops = roomHopLimit(deps, agentCount);
  const over = targets.filter((t) => t.hop > maxHops);
  const [first] = over;
  if (first !== undefined) {
    const hop = { reason: 'hop_limit' as const, limit: maxHops };
    const held = { heldAgentIds: over.map((t) => t.agentId) };
    await recordWakeHeld(deps, { ...droppedPayload(row, reply, first, hop), ...held });
  }
  const within = targets.filter((t) => t.hop <= maxHops);
  await forEachConcurrently(within, (target) =>
    wakeMember(deps, row, reply, target, { definitionVersion, agentCount }),
  );
}

export async function abandonReply(deps: RoutingDeps, row: EventRow): Promise<void> {
  const found = await mentionedMembers(deps, row);
  if (found === undefined) return;
  const { reply, targets, agentCount } = found;
  const maxHops = roomHopLimit(deps, agentCount);
  const pending = targets.filter((t) => t.hop <= maxHops);
  await forEachConcurrently(pending, async (target) => {
    if (await alreadyWoken(deps, row, target.agentId)) return;
    const why = { reason: 'guard_unavailable' as const, limit: 0 };
    await recordWakeHeld(deps, droppedPayload(row, reply, target, why));
  });
}

async function approvedWakeCleared(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  definitionVersion: string,
): Promise<boolean> {
  if (await alreadyWoken(deps, row, target.agentId)) return true;
  const verdict = await proposeWake(deps, row, reply, target, definitionVersion);
  if (verdict.allowed) return true;
  const why = { event: 'room.held_wake_not_cleared', eventId: row.id, reason: verdict.reason };
  deps.logger.warn({ ...why, recipientAgentId: target.agentId }, 'approved wake not cleared');
  return false;
}

export async function wakeApprovedMention(
  deps: RoutingDeps,
  row: EventRow,
  held: AgentMessageDroppedPayload,
): Promise<boolean> {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || held.correlationId === undefined) return false;
  const reply = parsed.data;
  const { recipientAgentId: agentId, hop, correlationId } = held;
  if (await heldWakeStale(deps, row, reply, agentId)) return false;
  const parent = await parentOf(deps, row, reply);
  if (parent === undefined) return false;
  const target = { agentId, hop, correlationId };
  if (!(await approvedWakeCleared(deps, row, reply, target, parent.definitionVersion))) {
    return false;
  }
  await wakeAgent(deps, await wakeWithHandle(deps, row, reply, target));
  return true;
}

export function createRoomReplySubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: ROOM_REPLY_CURSOR_NAME,
    selectSql: SELECT_REPLIES,
    types: [EVENT_TYPES.agentReply],
    handle: handleReply,
    abandon: abandonReply,
  });
}
