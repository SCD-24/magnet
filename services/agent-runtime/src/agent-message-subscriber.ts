import { withUserContext } from '@magnet/db';
import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  agentMessageEventPayloadSchema,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  AgentMessageEventPayload,
} from '@magnet/runtime-contracts';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import { wakeAgent } from './agent-wake.js';
import type { AgentWake } from './agent-wake.js';
import { orSkip } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';

/** Default cursor name of the agent-message router. */
export const AGENT_MESSAGE_CURSOR_NAME = 'agent-message-router';

const SELECT_AGENT_MESSAGES = selectEventsSql(EVENT_TYPES.agentMessage, 'untrusted');

// The text lives only here, never in the event payload (see migration 0020).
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

/** What a delivery drop records: the message's lineage, the cap and its limit. */
function droppedPayload(
  payload: AgentMessageEventPayload,
  reason: AgentMessageDroppedPayload['reason'],
  limit: number,
): AgentMessageDroppedPayload {
  // The wake cap is checked per wake, so a wake_limit row names only its own recipient.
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
    // The recipient task keeps the message's hop unchanged; the correlation id carries through.
    hop: payload.hop,
    correlationId: payload.correlationId,
    threadId: payload.threadId,
    messageId: payload.messageId,
    kind: payload.inReplyTo === undefined ? 'message' : 'reply',
    // The sender's send was cleared by the Guard (guardAgentWake) with this taint; it travels on.
    taint: payload.taint ?? [],
    wakeCap: { limit: maxWakes, dropped: droppedPayload(payload, 'wake_limit', maxWakes) },
  };
}

/** Drop (record and log, never retry) a message whose hop is over the limit. */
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

/** The sender's handle, owner-scoped; undefined on a miss or a failed lookup (the id is framed). */
async function senderHandleOf(
  deps: RoutingDeps,
  row: EventRow,
  senderAgentId: string,
): Promise<string | undefined> {
  try {
    return (await deps.agents.getAgent({ userId: row.user_id, agentId: senderAgentId }))?.handle;
  } catch {
    return undefined;
  }
}

/** The wake to run; undefined (and logged) when the text or recipient is gone. */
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

async function deliver(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
): Promise<void> {
  const limits = deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS;
  if (payload.hop > limits.maxHops) {
    await dropOverHop(deps, row, payload, limits.maxHops);
    return;
  }
  const wake = await wakeFor(deps, row, payload, limits.maxWakesPerCorrelation);
  if (wake !== undefined) await wakeAgent(deps, wake);
}

async function handleAgentMessage(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = agentMessageEventPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) {
    skip(deps, 'agent_message.invalid', row);
    return;
  }
  await deliver(deps, row, parsed.data);
}

/**
 * Create the agent.message subscriber: LISTEN event_log, start one recipient task per
 * untrusted agent.message event (idempotent per event and recipient).
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createAgentMessageSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: AGENT_MESSAGE_CURSOR_NAME,
    selectSql: SELECT_AGENT_MESSAGES,
    handle: handleAgentMessage,
  });
}
