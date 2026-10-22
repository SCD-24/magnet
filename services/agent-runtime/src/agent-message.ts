import { withUserContext } from '@magnet/db';
import {
  AGENT_MESSAGE_TOOL_INPUT_SCHEMA,
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_MESSAGE_TOOL_REF,
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  agentMessageEventPayloadSchema,
  agentMessageToolInputSchema,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageLimits,
  AgentMessageToolInput,
  AgentTool,
  SendAgentMessageInput,
  SendAgentMessageResult,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { capRefusal, droppedPayload, exceededCap, nextHop } from './agent-message-caps.js';
import type { Cap } from './agent-message-caps.js';
import { guardAgentWake } from './agent-wake.js';
import { logCapped, recordDropped } from './agent-message-dropped.js';
import type { CapLogger } from './agent-message-dropped.js';
import type { AlertRecorder } from './guard-error.js';
import { refusal, rejected } from './agent-message-guard.js';
import type { GuardClient } from './agent-message-guard.js';
import { NOT_A_MEMBER, planDirect, refuseInRoom } from './agent-message-recipients.js';
import type { HandleResolver, SendPlan } from './agent-message-recipients.js';

export type { MessageProposal } from './agent-message-guard.js';

const EVENT_TRUST = 'untrusted';
const DEFAULT_PRIORITY = 'normal';
const TOOL_DESCRIPTION =
  "Send a message to another of the user's own agents. The recipient is addressed by handle " +
  'and handles the message as a separate task; you do not get a reply in this turn.';
const RLS_VIOLATION = '42501';

/** Dependencies of the sendAgentMessage activity. */
export interface AgentMessageDeps {
  pool: pg.Pool;
  /** Owner-scoped handle resolution against the registry. */
  agents: HandleResolver;
  /** Policy Guard (mTLS as the agent runtime workload). */
  guard: GuardClient;
  newId: () => string;
  /** Hop, fan-out and rate caps; the defaults apply when unset. */
  limits?: AgentMessageLimits;
  /** Receives agent_message.capped warnings. */
  logger?: CapLogger;
  /** Receives agent_wake.guard_unauthenticated when the Guard refuses the runtime's credential. */
  alerts?: AlertRecorder;
}

/** The built-in send_agent_message tool exposed to the model when the Guard is configured. */
export function agentMessageTool(): AgentTool {
  return {
    modelName: AGENT_MESSAGE_TOOL_NAME,
    toolRef: AGENT_MESSAGE_TOOL_REF,
    toolId: 'magnet',
    version: 0,
    action: AGENT_MESSAGE_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    inputSchema: AGENT_MESSAGE_TOOL_INPUT_SCHEMA,
    destination: '',
    credentialHandle: '',
  };
}

interface Scope {
  hop: number;
  correlationId: string | null;
  /** Thread of the message being replied to, when in_reply_to is set. */
  replyThreadId: string | undefined;
}

/** Sender-task lineage and reply thread; undefined when the task or reply target is unknown. */
async function loadScope(
  client: pg.PoolClient,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
): Promise<Scope | undefined> {
  const task = await client.query<{ hop: number; correlation_id: string | null }>(
    'SELECT hop, correlation_id FROM runtime.task WHERE id = $1 AND owner_agent_id = $2',
    [input.taskId, input.senderAgentId],
  );
  const row = task.rows[0];
  if (row === undefined) return undefined;
  const base = { hop: row.hop, correlationId: row.correlation_id };
  if (msg.in_reply_to === undefined || msg.in_reply_to === null) {
    return { ...base, replyThreadId: undefined };
  }
  const parent = await client.query<{ thread_id: string }>(
    `SELECT thread_id FROM runtime.agent_message
      WHERE id = $1 AND (sender_agent_id = $2 OR recipient_agent_id = $2)`,
    [msg.in_reply_to, input.senderAgentId],
  );
  const thread = parent.rows[0]?.thread_id;
  return thread === undefined ? undefined : { ...base, replyThreadId: thread };
}

const INSERT_MESSAGE = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id, in_reply_to,
   idempotency_key, hop, sender_task_id, text, priority, event_id, room_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
  ON CONFLICT (user_id, sender_agent_id, idempotency_key) DO NOTHING RETURNING id`;

const SELECT_EXISTING = `SELECT id FROM runtime.agent_message
  WHERE user_id = $1 AND sender_agent_id = $2 AND idempotency_key = $3`;

// One send transaction per user at a time, so the count checks below see every earlier insert.
const LOCK_USER = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/** One message to write: `input.requestId` is its idempotency key. */
interface WriteArgs {
  input: SendAgentMessageInput;
  msg: AgentMessageToolInput;
  recipientId: string;
  priority: string;
  /** The room it is sent in (equals its thread id); null for a direct message. */
  roomId: string | null;
  /** `rootId` is the conversation root when the sender task has none: the send's first message. */
  ids: { messageId: string; eventId: string; rootId: string };
}

/** The row's derived lineage: thread, correlation id and hop. */
interface Lineage {
  threadId: string;
  correlationId: string;
  hop: number;
  inReplyTo: string | null;
}

function lineageOf(w: WriteArgs, scope: Scope): Lineage {
  return {
    threadId: w.roomId ?? scope.replyThreadId ?? w.ids.messageId,
    correlationId: scope.correlationId ?? w.ids.rootId,
    hop: scope.correlationId === null ? 0 : scope.hop + 1,
    inReplyTo: w.msg.in_reply_to ?? null,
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
    threadId,
    correlationId,
    ...(inReplyTo === null ? {} : { inReplyTo }),
    ...(roomId === null ? {} : { roomId }),
    idempotencyKey: requestId,
    hop,
    senderTaskId: taskId,
    priority,
    // The woken task starts with the sender turn's taint; an untainted event stays unchanged.
    ...(input.taint === undefined || input.taint.length === 0 ? {} : { taint: input.taint }),
  });
  await client.query(INSERT_EVENT, [
    ...[ids.eventId, senderAgentId, taskId, EVENT_TYPES.agentMessage, JSON.stringify(payload)],
    ...[userId, `agent:${senderAgentId}`, EVENT_TRUST],
  ]);
}

/** Insert the message and its agent.message event; false when the key was already used. */
async function insertMessage(client: pg.PoolClient, w: WriteArgs, scope: Scope): Promise<boolean> {
  const { input, msg, recipientId, priority, ids } = w;
  const l = lineageOf(w, scope);
  const inserted = await client.query(INSERT_MESSAGE, [
    ...[ids.messageId, input.userId, input.senderAgentId, recipientId, l.threadId],
    ...[l.correlationId, l.inReplyTo, input.requestId, l.hop, input.taskId, msg.text],
    ...[priority, ids.eventId, w.roomId],
  ]);
  if (inserted.rowCount === 0) return false;
  await insertEvent(client, w, l);
  return true;
}

/** Record the dropped event of a send over a cap and return the refusal. */
async function refuseCap(
  client: pg.PoolClient,
  deps: AgentMessageDeps,
  w: WriteArgs,
  scope: Scope,
  cap: Cap,
): Promise<SendAgentMessageResult> {
  const dropped = droppedPayload({ ...w, threadId: lineageOf(w, scope).threadId }, scope, cap);
  if (await recordDropped(client, deps.newId, dropped)) logCapped(deps.logger, dropped);
  return capRefusal(cap);
}

/**
 * Insert the messages of one send under the caps, inside the per-user locked transaction. A
 * room send writes one message per recipient, all or none: it fits the caps only if every one
 * of them does.
 */
async function writeLocked(
  client: pg.PoolClient,
  deps: AgentMessageDeps,
  ws: [WriteArgs, ...WriteArgs[]],
  scope: Scope,
): Promise<SendAgentMessageResult> {
  const [first] = ws;
  const { userId, senderAgentId } = first.input;
  await client.query(LOCK_USER, [userId]);
  const existing = await client.query<{ id: string }>(SELECT_EXISTING, [
    ...[userId, senderAgentId, first.input.requestId],
  ]);
  const firstId = existing.rows[0]?.id;
  if (firstId !== undefined) return { status: 'sent', messageId: firstId, duplicate: true };
  const limits = deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS;
  const cap = await exceededCap(client, first.input, limits, ws.length);
  if (cap !== undefined) return refuseCap(client, deps, first, scope, cap);
  for (const w of ws) {
    // Never reached for a key under the lock; throwing rolls back the earlier rows of the send.
    if (!(await insertMessage(client, w, scope))) throw new Error('message could not be sent');
  }
  return { status: 'sent', messageId: first.ids.messageId, duplicate: false };
}

/**
 * Write once per (user, sender, request id); a repeat returns the first message id without
 * counting against the caps. Under the per-user lock a send over the fan-out or hourly cap
 * writes an agent.message.dropped event instead of the message. A room send the database
 * refuses because a party is not a member (RLS WITH CHECK) is rejected as not_a_member.
 */
async function writeMessages(
  deps: AgentMessageDeps,
  ws: [WriteArgs, ...WriteArgs[]],
  scope: Scope,
): Promise<SendAgentMessageResult> {
  try {
    return await withUserContext(deps.pool, ws[0].input.userId, (client) =>
      writeLocked(client, deps, ws, scope),
    );
  } catch (err) {
    if ((err as { code?: string }).code === RLS_VIOLATION && ws[0].roomId !== null) {
      return rejected(`${NOT_A_MEMBER}: sender and recipients must all be members of the room`);
    }
    throw err;
  }
}

/** Refuse a send whose hop exceeds the limit: an agent.message.dropped event, no message row. */
async function refuseHop(
  deps: AgentMessageDeps,
  w: Pick<WriteArgs, 'input' | 'recipientId'> & { threadId?: string | undefined },
  scope: Scope,
  cap: Cap,
): Promise<SendAgentMessageResult> {
  const dropped = droppedPayload(w, scope, cap);
  const inserted = await withUserContext(deps.pool, w.input.userId, (c) =>
    recordDropped(c, deps.newId, dropped),
  );
  if (inserted) logCapped(deps.logger, dropped);
  return capRefusal(cap);
}

/** The first non-ALLOW Guard outcome over the plan's recipients, as a result; else undefined. */
async function askGuard(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  plan: SendPlan,
): Promise<SendAgentMessageResult | undefined> {
  const priority = msg.priority ?? DEFAULT_PRIORITY;
  for (const target of plan.targets) {
    // The shared wake guard: the same MESSAGE proposal a room @mention wake makes.
    const proposal = {
      ...{ requestId: target.requestId, userId: input.userId, recipientId: target.id },
      ...{ senderAgentId: input.senderAgentId, senderTaskId: input.taskId },
      ...{ definitionVersion: input.definitionVersion, taint: input.taint ?? [] },
      ...{ text: msg.text, inReplyTo: msg.in_reply_to ?? null, priority },
    };
    const verdict = await guardAgentWake(deps.guard, proposal, deps.alerts);
    if (verdict.allowed) continue;
    return verdict.outcome === undefined
      ? rejected('message not permitted')
      : refusal(verdict.outcome);
  }
  return undefined;
}

/** Every recipient's message with its own ids; a room send's messages share the first's root. */
function writeArgsOf(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  plan: SendPlan,
): WriteArgs[] {
  const priority = msg.priority ?? DEFAULT_PRIORITY;
  const rootId = deps.newId();
  return plan.targets.map((t, i) => {
    const ids = { messageId: i === 0 ? rootId : deps.newId(), eventId: deps.newId(), rootId };
    return {
      ...{ input: { ...input, requestId: t.requestId }, msg, recipientId: t.id },
      ...{ priority, roomId: plan.roomId, ids },
    };
  });
}

/** Send a planned message under the hop limit, the Guard and the caps. */
async function sendPlanned(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  plan: SendPlan,
): Promise<SendAgentMessageResult> {
  const scope = await withUserContext(deps.pool, input.userId, (c) => loadScope(c, input, msg));
  if (scope === undefined) return rejected('unknown task or in_reply_to message');
  const maxHops = (deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  const hopCap: Cap = { reason: 'hop_limit', limit: maxHops };
  const recipientId = plan.targets[0]?.id ?? '';
  if (nextHop(scope) > maxHops) {
    const threadId = plan.roomId ?? scope.replyThreadId;
    return refuseHop(deps, { input, recipientId, threadId }, scope, hopCap);
  }
  const refused = await askGuard(deps, input, msg, plan);
  if (refused !== undefined) return refused;
  const [first, ...rest] = writeArgsOf(deps, input, msg, plan);
  return first === undefined
    ? rejected('no recipients')
    : writeMessages(deps, [first, ...rest], scope);
}

/**
 * Build the sendAgentMessage activity: validate the model input, resolve the recipient handle
 * (owner-scoped), refuse a message over the hop limit (before the Guard; no row), ask the Guard
 * (MESSAGE, arguments carry only a text hash), then on ALLOW write
 * the immutable message row and its untrusted agent.message event in one RLS-scoped
 * transaction. Retries with the same requestId return the first message id and write nothing.
 * A send from a room task (or with `room: true`) is refused: rooms hand off by @mention.
 * @param deps - pool, registry, Guard client and id generator.
 */
export function createSendAgentMessage(
  deps: AgentMessageDeps,
): (input: SendAgentMessageInput) => Promise<SendAgentMessageResult> {
  return async (input) => {
    const parsed = agentMessageToolInputSchema.safeParse(input.input);
    if (!parsed.success) return rejected('invalid send_agent_message input');
    const msg = parsed.data;
    const inRoom = await refuseInRoom(deps.pool, input, msg);
    if (inRoom !== undefined) return inRoom;
    const plan = await planDirect(deps.agents, input, msg);
    if ('status' in plan) return plan;
    return sendPlanned(deps, input, msg, plan);
  };
}
