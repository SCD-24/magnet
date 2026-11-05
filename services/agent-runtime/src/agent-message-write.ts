import { withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  agentMessageEventPayloadSchema,
  originField,
} from '@magnet/runtime-contracts';
import type { AGENT_MESSAGE_KINDS, SendAgentMessageInput } from '@magnet/runtime-contracts';
import type pg from 'pg';

const EVENT_TRUST = 'untrusted';
const DEFAULT_KIND: AgentMessageKind = 'message';

/** Kind of an agent message row: an ordinary message, a delegation or a delegation result. */
export type AgentMessageKind = (typeof AGENT_MESSAGE_KINDS)[number];

export interface Scope {
  hop: number;
  correlationId: string | null;
  /** Thread of the message being replied to, when in_reply_to is set. */
  replyThreadId: string | undefined;
}

const INSERT_MESSAGE = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, in_reply_to,
   idempotency_key, hop, sender_task_id, text, priority, event_id, room_id, kind)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
  ON CONFLICT (user_id, sender_agent_id, idempotency_key) DO NOTHING RETURNING id`;

export const SELECT_EXISTING = `SELECT id FROM runtime.agent_message
  WHERE user_id = $1 AND sender_agent_id = $2 AND idempotency_key = $3`;

// One send transaction per user at a time, so the count checks see every earlier insert.
export const LOCK_USER = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/**
 * One message to write: `input.requestId` is its idempotency key and `input.threadId`, when
 * set, is the sender's own thread (recorded as `senderThreadId` on the event).
 */
export interface WriteArgs {
  input: SendAgentMessageInput;
  msg: { text: string; in_reply_to?: string | null | undefined };
  recipientId: string;
  priority: string;
  /** The room it is sent in (equals its thread id); null for a direct message. */
  roomId: string | null;
  /** `rootId` is the conversation root when the sender task has none: the send's first message. */
  ids: { messageId: string; eventId: string; rootId: string };
  /** The row's kind; 'message' when unset (an ordinary message's event carries no kind). */
  kind?: AgentMessageKind;
}

/** The row's derived lineage: thread, correlation id and hop. */
export interface Lineage {
  threadId: string;
  correlationId: string;
  hop: number;
  inReplyTo: string | null;
}

/** The thread, correlation id, hop and parent of a message written under `scope`. */
export function lineageOf(w: WriteArgs, scope: Scope): Lineage {
  return {
    threadId: w.roomId ?? scope.replyThreadId ?? w.ids.messageId,
    correlationId: scope.correlationId ?? w.ids.rootId,
    hop: scope.correlationId === null ? 0 : scope.hop + 1,
    inReplyTo: w.msg.in_reply_to ?? null,
  };
}

/** The event's kind field: absent for an ordinary message, so its event stays unchanged. */
function kindField(w: WriteArgs): { kind?: AgentMessageKind } {
  return w.kind === undefined || w.kind === DEFAULT_KIND ? {} : { kind: w.kind };
}

/** The event's taint and origin fields: absent when empty. */
function provenanceOf({ taint, origin }: SendAgentMessageInput) {
  return {
    ...(taint === undefined || taint.length === 0 ? {} : { taint }),
    ...originField(origin),
  };
}

async function insertEvent(client: pg.PoolClient, w: WriteArgs, l: Lineage): Promise<void> {
  const { input, recipientId, priority, ids, roomId } = w;
  const { userId, senderAgentId, taskId, requestId } = input;
  const { threadId, correlationId, hop, inReplyTo } = l;
  const payload = agentMessageEventPayloadSchema.parse({
    messageId: ids.messageId,
    userId,
    senderAgentId,
    recipientAgentId: recipientId,
    ...{ threadId, correlationId },
    ...(inReplyTo === null ? {} : { inReplyTo }),
    ...(roomId === null ? {} : { roomId }),
    idempotencyKey: requestId,
    hop,
    senderTaskId: taskId,
    priority,
    // The woken task starts with the sender turn's taint; an untainted event stays unchanged.
    ...provenanceOf(input),
    // Where the sender's task runs, so the recipient's answer can come back to it.
    ...(input.threadId === undefined ? {} : { senderThreadId: input.threadId }),
    ...kindField(w),
  });
  await client.query(INSERT_EVENT, [
    ...[ids.eventId, senderAgentId, taskId, EVENT_TYPES.agentMessage, JSON.stringify(payload)],
    ...[userId, `agent:${senderAgentId}`, EVENT_TRUST],
  ]);
}

/** Insert the message and its agent.message event; false when the key was already used. */
export async function insertMessage(
  client: pg.PoolClient,
  w: WriteArgs,
  l: Lineage,
): Promise<boolean> {
  const { input, msg, recipientId, priority, ids } = w;
  const inserted = await client.query(INSERT_MESSAGE, [
    ...[ids.messageId, input.userId, input.senderAgentId, recipientId, l.threadId],
    ...[l.correlationId, l.inReplyTo, input.requestId, l.hop, input.taskId, msg.text],
    ...[priority, ids.eventId, w.roomId, w.kind ?? DEFAULT_KIND],
  ]);
  if (inserted.rowCount === 0) return false;
  await insertEvent(client, w, l);
  return true;
}

/** A return message whose lineage the caller already derived (and whose send it already guarded). */
export interface ReturnMessage {
  args: WriteArgs;
  lineage: Lineage;
}

/**
 * Write one agent.message row and event with the given lineage under the per-user lock, on the
 * caller's transaction, once per (user, sender, idempotency key). Calls no Guard and applies no
 * caps: the caller guards. A repeat writes nothing and returns the first message id.
 * @param client - a client inside the caller's user-scoped transaction.
 * @param m - the message and its lineage.
 * @returns the message id and whether the key had already been used.
 */
export async function writeReturnMessageTx(
  client: pg.PoolClient,
  m: ReturnMessage,
): Promise<{ messageId: string; duplicate: boolean }> {
  const { input } = m.args;
  await client.query(LOCK_USER, [input.userId]);
  const existing = await client.query<{ id: string }>(SELECT_EXISTING, [
    ...[input.userId, input.senderAgentId, input.requestId],
  ]);
  const firstId = existing.rows[0]?.id;
  if (firstId !== undefined) return { messageId: firstId, duplicate: true };
  // Never false for a key under the lock; throwing rolls back.
  if (!(await insertMessage(client, m.args, m.lineage))) throw new Error('message not written');
  return { messageId: m.args.ids.messageId, duplicate: false };
}

/**
 * Write one agent.message row and event with the given lineage under the per-user lock,
 * once per (user, sender, idempotency key). Calls no Guard and applies no caps: the caller
 * guards. A repeat writes nothing and returns the first message id.
 * @returns the message id and whether the key had already been used.
 */
export async function writeReturnMessage(
  pool: pg.Pool,
  m: ReturnMessage,
): Promise<{ messageId: string; duplicate: boolean }> {
  return withUserContext(pool, m.args.input.userId, (client) => writeReturnMessageTx(client, m));
}
