import type { Client } from '@connectrpc/connect';
import { createPool } from '@magnet/db';
import type { Agents, UserDirectory } from '@magnet/guard-proto';
import { AuthError } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import { monotonicFactory, ulid } from 'ulid';
import type { Verifier } from './routes.js';

/** Test verifier: token `good-<name>` yields subject `<name>`; anything else is rejected. */
export const stubVerifier: Verifier = {
  verify(input) {
    const token = (input ?? '').replace(/^Bearer\s+/i, '');
    if (!token.startsWith('good-')) return Promise.reject(new AuthError('invalid', 'bad'));
    return Promise.resolve({
      issuer: 'https://issuer',
      subject: token.slice('good-'.length),
      preferredUsername: 'name',
      email: `${token.slice('good-'.length)}@example.com`,
      emailVerified: true,
    });
  },
};

/** Test user directory mapping subject -> fixed user id (default agent id given). */
export function stubDirectory(
  ids: Record<string, string>,
  defaultAgentId = '',
): Client<typeof UserDirectory> {
  const ensureUser = (req: { subject: string }): Promise<unknown> =>
    Promise.resolve({
      ...{ userId: ids[req.subject], username: `u-${req.subject}`, defaultAgentId },
      status: 'approved',
    });
  return { ensureUser } as unknown as Client<typeof UserDirectory>;
}

/** Test agents client around a listAgents function. */
export function stubAgents(listAgents: (req: unknown) => unknown): Client<typeof Agents> {
  return { listAgents: (r: unknown) => Promise.resolve(listAgents(r)) } as unknown as Client<
    typeof Agents
  >;
}

/**
 * Event-id source for the inserters below. Plain `ulid()` is random within one millisecond, so two
 * events inserted back to back could sort out of insertion order; a monotonic factory never does.
 */
const eventUlid = monotonicFactory();

/** Insert a message.received event for a user (append-only log; never cleaned up). */
export async function insertMessage(
  pool: ReturnType<typeof createPool>,
  userId: string,
  threadId: string,
): Promise<string> {
  const id = eventUlid();
  await withUserContext(pool, userId, (c) =>
    c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, 'message.received', $2, now(), $3, 'web-app', 'user')`,
      [id, JSON.stringify({ threadId }), userId],
    ),
  );
  return id;
}

/** Ids of one inserted agent message and its agent.message event. */
export interface InsertedAgentMessage {
  /** Id of the agent.message event, i.e. the `id` clients see. */
  eventId: string;
  messageId: string;
}

/** Fields of {@link insertAgentMessage}. */
export interface AgentMessageSeed {
  userId: string;
  threadId: string;
  senderAgentId: string;
  recipientAgentId: string;
  text: string;
  /** Skip the runtime.agent_message row, leaving a bare agent.message event. */
  eventOnly?: boolean;
}

/** Create a user with two active agents (append-only fixtures; never cleaned up). */
export async function insertAgentPair(
  pool: ReturnType<typeof createPool>,
  userId: string,
): Promise<{ senderAgentId: string; recipientAgentId: string }> {
  const senderAgentId = ulid();
  const recipientAgentId = ulid();
  const agentSql = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
  await withUserContext(pool, userId, async (c) => {
    await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, userId]);
    await c.query(agentSql, [senderAgentId, userId]);
    await c.query(agentSql, [recipientAgentId, userId]);
  });
  return { senderAgentId, recipientAgentId };
}

const INSERT_MESSAGE_ROW = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
   idempotency_key, hop, sender_task_id, text, event_id)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 1, $7, $8, $9)`;

const INSERT_AGENT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, NULL, NULL, 'agent.message', $2, now(), $3, $4, 'untrusted')`;

/** The agent.message event payload: the envelope without the text, as the runtime writes it. */
function agentEventPayload(seed: AgentMessageSeed, messageId: string): string {
  const { userId, threadId, senderAgentId, recipientAgentId } = seed;
  return JSON.stringify({
    ...{ messageId, userId, senderAgentId, recipientAgentId, threadId },
    ...{ correlationId: threadId, idempotencyKey: `k-${messageId}`, hop: 1 },
    ...{ senderTaskId: ulid(), priority: 'normal' },
  });
}

/**
 * Insert an agent.message event and (unless `eventOnly`) its runtime.agent_message row, the way
 * the runtime writes them: the text is only in the message row, never in the event payload.
 */
export async function insertAgentMessage(
  pool: ReturnType<typeof createPool>,
  seed: AgentMessageSeed,
): Promise<InsertedAgentMessage> {
  const eventId = eventUlid();
  const messageId = ulid();
  const { userId, threadId, senderAgentId, recipientAgentId, text } = seed;
  const payload = agentEventPayload(seed, messageId);
  const row = [messageId, userId, senderAgentId, recipientAgentId, threadId];
  await withUserContext(pool, userId, async (c) => {
    if (seed.eventOnly !== true) {
      await c.query(INSERT_MESSAGE_ROW, [...row, `k-${messageId}`, ulid(), text, eventId]);
    }
    await c.query(INSERT_AGENT_EVENT, [eventId, payload, userId, `agent:${senderAgentId}`]);
  });
  return { eventId, messageId };
}
