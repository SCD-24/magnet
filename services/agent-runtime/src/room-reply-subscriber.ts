import { withUserContext } from '@magnet/db';
import { DEFAULT_AGENT_MESSAGE_LIMITS, EVENT_TYPES } from '@magnet/runtime-contracts';
import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import { z } from 'zod';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import { frameAgentMessage } from './agent-message-frame.js';
import { loadRoom, resolveReplyTargets } from './room-routing.js';
import { createTaskFromSeed, orSkip } from './routing.js';
import type { EventRow, RoutingDeps, TaskSeed } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the room-reply router. */
export const ROOM_REPLY_CURSOR_NAME = 'room-reply-router';

const SELECT_REPLIES = selectEventsSql(EVENT_TYPES.agentReply, 'untrusted');

const replySchema = z.object({
  taskId: z.string().min(1),
  threadId: z.string().min(1),
  agentId: z.string().min(1),
  text: z.string(),
});
type Reply = z.infer<typeof replySchema>;

const SEED_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now()) ON CONFLICT (name) DO NOTHING`;

const SELECT_PARENT = `SELECT hop, correlation_id FROM runtime.task
  WHERE id = $1 AND owner_agent_id = $2`;

/** The replying task's place in its conversation; undefined when the task is unknown. */
async function parentOf(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
): Promise<{ hop: number; correlationId: string } | undefined> {
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const res = await c.query<{ hop: number; correlation_id: string | null }>(SELECT_PARENT, [
      ...[reply.taskId, reply.agentId],
    ]);
    const parent = res.rows[0];
    if (parent === undefined) return undefined;
    return { hop: parent.hop, correlationId: parent.correlation_id ?? row.id };
  });
}

function droppedPayload(
  row: EventRow,
  reply: Reply,
  target: Target,
  why: { reason: AgentMessageDroppedPayload['reason']; limit: number },
): AgentMessageDroppedPayload {
  return {
    ...{ reason: why.reason, stage: 'delivery', userId: row.user_id, messageId: row.id },
    ...{ senderAgentId: reply.agentId, recipientAgentId: target.agentId },
    ...{ senderTaskId: reply.taskId, correlationId: target.correlationId },
    threadId: reply.threadId,
    ...{ hop: target.hop, limit: why.limit },
  };
}

interface Target {
  agentId: string;
  hop: number;
  correlationId: string;
}

/** The task a mention creates for one member. */
function seedFor(row: EventRow, reply: Reply, target: Target, maxWakes: number): TaskSeed {
  const { agentId, hop, correlationId } = target;
  const wakeLimit = { reason: 'wake_limit' as const, limit: maxWakes };
  return {
    ...{ row, agentId, hop, correlationId },
    wakeCap: { limit: maxWakes, dropped: droppedPayload(row, reply, target, wakeLimit) },
    // Never the reply text: task rows are readable by roles that must not see it.
    goal: `Respond to a mention from agent ${reply.agentId}`,
    requestedBy: `agent:${reply.agentId}`,
    input: {
      threadId: reply.threadId,
      mode: 'normal',
      userText: frameAgentMessage({ senderAgentId: reply.agentId, hop, text: reply.text }),
    },
  };
}

/** Wake one mentioned member, or record (never retry) that its hop is over the limit. */
async function wakeMember(
  deps: RoutingDeps,
  row: EventRow,
  reply: Reply,
  target: Target,
): Promise<void> {
  const limits = deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS;
  if (target.hop > limits.maxHops) {
    const dropped = droppedPayload(row, reply, target, {
      reason: 'hop_limit',
      limit: limits.maxHops,
    });
    await withUserContext(deps.pool, row.user_id, (c) => recordDropped(c, deps.newId, dropped));
    logCapped(deps.logger, dropped);
    return;
  }
  await createTaskFromSeed(deps, seedFor(row, reply, target, limits.maxWakesPerCorrelation));
}

async function handleReply(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || !parsed.data.text.includes('@')) return;
  const reply = parsed.data;
  const room = await loadRoom(deps, row.user_id, reply.threadId);
  const parent = room === undefined ? undefined : await parentOf(deps, row, reply);
  if (room === undefined || parent === undefined) return;
  const lookup = (handle: string): Promise<string | undefined> =>
    orSkip(deps.agents.resolveHandle({ userId: row.user_id, handle }));
  const text = { senderAgentId: reply.agentId, text: reply.text };
  const ctx = { room, eventId: row.id };
  const targets = await resolveReplyTargets(deps, row.user_id, text, ctx, lookup);
  for (const agentId of targets) {
    const { hop, correlationId } = parent;
    await wakeMember(deps, row, reply, { agentId, hop: hop + 1, correlationId });
  }
}

/**
 * Create the room-reply subscriber: LISTEN event_log, and for each agent.reply in a room that
 * @mentions other members, wake them (hop + 1, same correlation, idempotent per reply and member).
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createRoomReplySubscriber(deps: SubscriberDeps): Subscriber {
  const inner = createEventSubscriber(deps, {
    cursorName: ROOM_REPLY_CURSOR_NAME,
    selectSql: SELECT_REPLIES,
    handle: handleReply,
  });
  // A brand-new cursor starts at "now": replies from before this router existed are not replayed.
  let seeded: Promise<unknown> | undefined;
  const seed = (): Promise<unknown> => {
    seeded ??= deps.pool.query(SEED_CURSOR, [ROOM_REPLY_CURSOR_NAME, ulid()]);
    return seeded;
  };
  return {
    start: async () => {
      await seed();
      await inner.start();
    },
    stop: () => inner.stop(),
    drain: async () => {
      await seed();
      await inner.drain();
    },
  };
}
