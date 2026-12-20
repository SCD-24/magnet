import { withUserContext } from '@magnet/db';
import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  agentMessageEventPayloadSchema,
  originField,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  AgentMessageEventPayload,
} from '@magnet/runtime-contracts';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import { senderHandleOf, wakeAgent } from './agent-wake.js';
import type { AgentWake } from './agent-wake.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { isThreadArchived } from './thread-archived.js';

export const AGENT_MESSAGE_CURSOR_NAME = 'agent-message-router';

const SELECT_AGENT_MESSAGES = selectEventsSql(EVENT_TYPES.agentMessage, 'untrusted');

const SELECT_TEXT = 'SELECT text FROM runtime.agent_message WHERE id = $1';

async function loadText(
  deps: RoutingDeps,
  row: EventRow,
  messageId: string,
): Promise<string | undefined> {
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const res = await c.query<{ text: string }>(SELECT_TEXT, [messageId]);
    return res.rows[0]?.text;
  });
}

function skip(deps: RoutingDeps, event: string, row: EventRow): void {
  deps.logger.warn({ event, eventId: row.id }, 'skipping agent message');
}

function droppedPayload(
  payload: AgentMessageEventPayload,
  reason: AgentMessageDroppedPayload['reason'],
  limit: number,
): AgentMessageDroppedPayload {
  const held = reason === 'wake_limit' ? { heldAgentIds: [payload.recipientAgentId] } : {};
  return {
    ...{ reason, stage: 'delivery', userId: payload.userId, messageId: payload.messageId },
    ...{ senderAgentId: payload.senderAgentId, recipientAgentId: payload.recipientAgentId },
    ...{ senderTaskId: payload.senderTaskId, correlationId: payload.correlationId },
    ...{ hop: payload.hop, limit, threadId: payload.threadId },
    ...held,
  };
}

function toWake(
  row: EventRow,
  payload: AgentMessageEventPayload,
  agentId: string,
  text: string,
  maxWakes: number,
): AgentWake {
  return {
    via: 'message',
    row,
    text,
    recipientAgentId: agentId,
    senderAgentId: payload.senderAgentId,
    senderTaskId: payload.senderTaskId,
    hop: payload.hop,
    correlationId: payload.correlationId,
    threadId: payload.threadId,
    messageId: payload.messageId,
    kind: payload.inReplyTo === undefined ? 'message' : 'reply',
    taint: payload.taint ?? [],
    ...originField(payload.origin),
    wakeCap: { limit: maxWakes, dropped: droppedPayload(payload, 'wake_limit', maxWakes) },
    skipIfArchived: true,
  };
}

async function dropOverHop(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
  maxHops: number,
): Promise<void> {
  const dropped = droppedPayload(payload, 'hop_limit', maxHops);
  const inserted = await withUserContext(deps.pool, row.user_id, (c) =>
    recordDropped(c, deps.newId, dropped),
  );
  if (inserted) logCapped(deps.logger, dropped);
}

async function wakeFor(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
  maxWakes: number,
): Promise<AgentWake | undefined> {
  const text = await loadText(deps, row, payload.messageId);
  if (text === undefined) {
    skip(deps, 'agent_message.missing_text', row);
    return undefined;
  }
  const agentId = payload.recipientAgentId;
  const recipient = await orSkip(deps.agents.getAgent({ userId: row.user_id, agentId }));
  if (recipient === undefined) {
    skip(deps, 'agent_message.no_recipient', row);
    return undefined;
  }
  const senderHandle = await senderHandleOf(deps, row, payload.senderAgentId);
  return { ...toWake(row, payload, recipient, text, maxWakes), senderHandle };
}

async function targetsArchivedThread(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
): Promise<boolean> {
  if (payload.roomId !== undefined) return false;
  if (!(await isThreadArchived(deps.pool, row.user_id, payload.threadId))) return false;
  deps.logger.info(
    {
      event: 'agent_message.thread_archived',
      eventId: row.id,
      messageId: payload.messageId,
      senderAgentId: payload.senderAgentId,
      recipientAgentId: payload.recipientAgentId,
    },
    'agent message not delivered: its thread is archived',
  );
  return true;
}

async function deliver(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
): Promise<void> {
  const limits = deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS;
  if (await targetsArchivedThread(deps, row, payload)) return;
  if (payload.hop > limits.maxHops) {
    await dropOverHop(deps, row, payload, limits.maxHops);
    return;
  }
  const wake = await wakeFor(deps, row, payload, limits.maxWakesPerCorrelation);
  if (wake !== undefined) await wakeAgent(deps, wake);
}

export async function handleAgentMessage(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = agentMessageEventPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) {
    skip(deps, 'agent_message.invalid', row);
    return;
  }
  const { kind } = parsed.data;
  if (kind !== undefined && kind !== 'message') return;
  await deliver(deps, row, parsed.data);
}

export function createAgentMessageSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: AGENT_MESSAGE_CURSOR_NAME,
    selectSql: SELECT_AGENT_MESSAGES,
    types: [EVENT_TYPES.agentMessage],
    handle: handleAgentMessage,
  });
}
