import { withUserContext } from '@magnet/db';
import {
  AGENT_REPLY_VIA_ROOM_POST,
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  effectiveRoomHops,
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
import { loadRoom, resolveReplyTargets } from './room-routing.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the room-reply router. */
export const ROOM_REPLY_CURSOR_NAME = 'room-reply-router';

const SELECT_REPLIES = selectEventsSql(EVENT_TYPES.agentReply, 'untrusted');

/** An agent.reply event's payload. */
export const replySchema = z.object({
  taskId: z.string().min(1),
  threadId: z.string().min(1),
  agentId: z.string().min(1),
  text: z.string(),
  // The replying round's taint labels; absent on events from before the field existed.
  taint: z.array(z.string()).optional(),
  // Set on a room post, which is routed like a reply but is never its task's answer.
  via: z.literal(AGENT_REPLY_VIA_ROOM_POST).optional(),
});
export type Reply = z.infer<typeof replySchema>;

const SELECT_PARENT = `SELECT hop, correlation_id, definition_version FROM runtime.task
  WHERE id = $1 AND owner_agent_id = $2`;

/** The replying task's place in its conversation and the definition version it runs under. */
interface Parent {
  hop: number;
  correlationId: string;
  definitionVersion: string;
}

/** The replying task's place in its conversation; undefined when the task is unknown. */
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

/** The agent.message.dropped payload for a wake of `target` by `reply` (source event `row`). */
export function droppedPayload(
  row: EventRow,
  reply: Reply,
  target: Target,
  why: { reason: AgentMessageDroppedPayload['reason']; limit: number; approvalId?: string },
): AgentMessageDroppedPayload {
  // The wake cap is checked per wake, so a wake_limit row names only its own recipient.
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

/** One member a mention would wake, with the hop and conversation its wake carries. */
export interface Target {
  agentId: string;
  hop: number;
  correlationId: string;
}

/** The wake a mention makes for one member. */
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
    senderHandle: opts.senderHandle,
    taint: reply.taint ?? [],
    wakeCap: { limit: maxWakes, dropped: droppedPayload(row, reply, target, wakeLimit) },
  };
}

/** The wake for one member with the sender framed by its handle (its id when none resolves). */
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

/**
 * Record a mention the Guard did not clear: nobody is woken, the reply stays posted. A taint hold
 * names the Guard approval it waits on, so approving it can wake the member (held-wake-approval-subscriber).
 */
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

/**
 * Propose a mention wake to the Policy Guard. The request id is stable per reply and member, so
 * re-proposing a wake whose approval was granted is answered ALLOW from that approval.
 */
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

/**
 * Ask the Policy Guard to clear a mention wake; a held wake is recorded. A replayed reply (each
 * drain re-reads a lookback window) whose wake already ran was cleared then: it is not proposed
 * again. An unreachable Guard throws, so the drain retries the reply.
 * @returns whether the member may be woken.
 */
export async function clearedByGuard(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
  definitionVersion: string,
): Promise<boolean> {
  if (await alreadyWoken(deps, row, target.agentId)) return true;
  const verdict = await proposeWake(deps, row, reply, target, definitionVersion);
  if (!verdict.allowed) await holdMention(deps, row, reply, target, verdict);
  return verdict.allowed;
}

/** The hop limit of a room handoff: the configured maxHops raised to one turn per agent, capped. */
function roomHopLimit(deps: RoutingDeps, agentCount: number): number {
  const maxHops = (deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  return effectiveRoomHops(maxHops, agentCount);
}

/**
 * Wake one mentioned member, or record (never retry) why not: its hop is over the limit, or the
 * Policy Guard did not clear the wake (a tainted reply is held, ASK). There is no workflow to
 * resume for a room wake; approving a held wake's approval wakes the member through
 * {@link wakeApprovedMention}, still tainted. A wake stopped by the per-conversation wake cap is
 * recorded by the wake itself (agent-wake.ts): one pause row per capped recipient.
 */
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

/** The members a room reply @mentions, each with the hop and conversation its wake would carry. */
async function mentionedMembers(
  deps: RoutingDeps,
  row: EventRow,
): Promise<
  { reply: Reply; targets: Target[]; definitionVersion: string; agentCount: number } | undefined
> {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.text.includes('@')) return undefined;
  const reply = parsed.data;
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

async function handleReply(deps: RoutingDeps, row: EventRow): Promise<void> {
  const found = await mentionedMembers(deps, row);
  if (found === undefined) return;
  const { reply, targets, definitionVersion, agentCount } = found;
  const maxHops = roomHopLimit(deps, agentCount);
  // Targets of one reply share a hop: all over the limit means ONE pause record naming every held agent.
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

/**
 * Give up on a reply whose Guard call kept failing: every mentioned member still pending (not
 * woken, and not over the hop limit, which wakeMember records without the Guard) gets a
 * guard_unavailable note, so the wake fails closed and the reply stays posted. A member already
 * noted for this reply (held or denied) keeps that note: recordDropped writes one per recipient.
 * Throws when it cannot record, so the reply is retried rather than lost.
 */
async function abandonReply(deps: RoutingDeps, row: EventRow): Promise<void> {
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

/**
 * Whether an approved held wake may go ahead: a wake that already ran needs no new proposal;
 * otherwise re-propose it (the Guard answers ALLOW from the approval) and log if it does not clear.
 */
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

/** Why an approved held wake no longer applies; undefined while it still does. */
export type StaleCheck = 'room_gone' | 'room_archived' | 'not_member' | 'agent_gone';

/**
 * Whether the room and the recipient a held wake was for still stand: approvals can wait a day,
 * and the room may since have been deleted or archived, or the member removed or deleted. The
 * checks match a live reply's routing (loadRoom, then membership as resolveReplyTargets reads it)
 * and an agent message's delivery (the registry's getAgent, NotFound meaning gone).
 */
export async function staleCheckOf(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  recipientAgentId: string,
): Promise<StaleCheck | undefined> {
  const room = await loadRoom(deps, row.user_id, reply.threadId);
  if (room === undefined) return 'room_gone';
  if (room.archived) return 'room_archived';
  if (!room.members.some((m) => m.agentId === recipientAgentId)) return 'not_member';
  const agent = { userId: row.user_id, agentId: recipientAgentId };
  if ((await orSkip(deps.agents.getAgent(agent))) === undefined) return 'agent_gone';
  return undefined;
}

/** Whether a held wake is stale (logged): then nobody is woken and the Guard is not asked. */
async function heldWakeStale(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  recipientAgentId: string,
): Promise<boolean> {
  const check = await staleCheckOf(deps, row, reply, recipientAgentId);
  if (check === undefined) return false;
  const what = { event: 'room.held_wake_stale', eventId: row.id, recipientAgentId, check };
  deps.logger.warn(what, 'approved wake no longer applies');
  return true;
}

/**
 * Deliver a mention wake the Guard held for approval, after the user approved it: if the room
 * and the member still stand, re-propose it under the same request id (the Guard answers ALLOW
 * from the approval) and wake the member with the reply's taint, so the woken task keeps it for
 * its whole run. Idempotent: a wake that already ran is only re-ensured, never proposed or
 * created twice. A permanent Guard failure skips the wake; a transient one throws, so the
 * approval is retried.
 * @param deps - routing dependencies.
 * @param row - the agent.reply event that carried the mention.
 * @param held - the taint_held agent.message.dropped payload recorded for the member.
 * @returns whether the member was (or already had been) woken.
 */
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

/**
 * Create the room-reply subscriber: LISTEN event_log, and for each agent.reply in a room that
 * @mentions other members, wake them (hop + 1, same correlation, idempotent per reply and member).
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createRoomReplySubscriber(deps: SubscriberDeps): Subscriber {
  // A brand-new cursor starts at "now": replies from before this router existed are not replayed.
  return createEventSubscriberFromNow(deps, {
    cursorName: ROOM_REPLY_CURSOR_NAME,
    selectSql: SELECT_REPLIES,
    handle: handleReply,
    abandon: abandonReply,
  });
}
