import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, agentMessageEventPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentMessageEventPayload } from '@magnet/runtime-contracts';
import { frameAgentMessage } from './agent-message-frame.js';
import { createTaskFromSeed, orSkip } from './routing.js';
import type { EventRow, RoutingDeps, TaskSeed } from './routing.js';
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

function toSeed(
  row: EventRow,
  payload: AgentMessageEventPayload,
  agentId: string,
  text: string,
): TaskSeed {
  const { senderAgentId } = payload;
  return {
    row,
    agentId,
    // Never the message text: task rows are readable by roles that must not see it.
    goal: `Respond to a message from agent ${senderAgentId}`,
    requestedBy: `agent:${senderAgentId}`,
    // The recipient task keeps the message's hop unchanged; the correlation id carries through.
    hop: payload.hop,
    correlationId: payload.correlationId,
    input: {
      threadId: payload.threadId,
      mode: 'normal',
      userText: frameAgentMessage({ senderAgentId, hop: payload.hop, text }),
    },
  };
}

async function deliver(
  deps: RoutingDeps,
  row: EventRow,
  payload: AgentMessageEventPayload,
): Promise<void> {
  const text = await loadText(deps, row, payload.messageId);
  if (text === undefined) {
    skip(deps, 'agent_message.missing_text', row);
    return;
  }
  const agentId = payload.recipientAgentId;
  const recipient = await orSkip(deps.agents.getAgent({ userId: row.user_id, agentId }));
  if (recipient === undefined) {
    skip(deps, 'agent_message.no_recipient', row);
    return;
  }
  await createTaskFromSeed(deps, toSeed(row, payload, recipient, text));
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
