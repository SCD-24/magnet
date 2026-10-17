import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { ActionKind, Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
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
import { logCapped, recordDropped } from './agent-message-dropped.js';
import type { CapLogger } from './agent-message-dropped.js';

const EVENT_TRUST = 'untrusted';
const DEFAULT_PRIORITY = 'normal';
const TOOL_DESCRIPTION =
  "Send a message to another of the user's own agents. The recipient is addressed by handle " +
  'and handles the message as a separate task; you do not get a reply in this turn.';

/** A Guard proposal for a message to another agent (arguments are JCS bytes). */
export interface MessageProposal {
  requestId: string;
  taskId: string;
  agentId: string;
  definitionVersion: string;
  kind: ActionKind;
  toolRef: string;
  arguments: Uint8Array;
  destination: string;
  credentialHandle: string;
  taint: string[];
  justification: string;
}

/** Dependencies of the sendAgentMessage activity. */
export interface AgentMessageDeps {
  pool: pg.Pool;
  /** Owner-scoped handle resolution against the registry. */
  agents: { resolveHandle(req: { userId: string; handle: string }): Promise<{ id: string }> };
  /** Policy Guard (mTLS as the agent runtime workload). */
  guard: { proposeAction(req: MessageProposal): Promise<ActionOutcome> };
  newId: () => string;
  /** Hop, fan-out and rate caps; the defaults apply when unset. */
  limits?: AgentMessageLimits;
  /** Receives agent_message.capped warnings. */
  logger?: CapLogger;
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

const rejected = (error: string): SendAgentMessageResult => ({ status: 'rejected', error });

/** Handles are stored lower-case without the `@` the model may include. */
function normalizeHandle(raw: string): string {
  return (raw.startsWith('@') ? raw.slice(1) : raw).toLowerCase();
}

/**
 * Guard arguments: JCS (RFC 8785) of the four keys, which are plain ASCII strings or null, so
 * writing them in code-point order is canonical. The text itself never leaves the runtime.
 */
function guardArguments(
  recipientId: string,
  input: AgentMessageToolInput,
  priority: string,
): Uint8Array {
  const textSha256 = createHash('sha256').update(input.text, 'utf8').digest('hex');
  const args = {
    in_reply_to: input.in_reply_to ?? null,
    priority,
    recipient_agent_id: recipientId,
    text_sha256: textSha256,
  };
  return new TextEncoder().encode(JSON.stringify(args));
}

/** Recipient id for a handle; undefined when it names no agent of this user. */
async function resolveRecipient(
  deps: AgentMessageDeps,
  userId: string,
  raw: string,
): Promise<string | undefined> {
  try {
    const agent = await deps.agents.resolveHandle({ userId, handle: normalizeHandle(raw) });
    return agent.id;
  } catch (err) {
    if (
      err instanceof ConnectError &&
      (err.code === Code.NotFound || err.code === Code.InvalidArgument)
    ) {
      return undefined;
    }
    throw err;
  }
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
   idempotency_key, hop, sender_task_id, text, priority, event_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  ON CONFLICT (user_id, sender_agent_id, idempotency_key) DO NOTHING RETURNING id`;

const SELECT_EXISTING = `SELECT id FROM runtime.agent_message
  WHERE user_id = $1 AND sender_agent_id = $2 AND idempotency_key = $3`;

// One send transaction per user at a time, so the count checks below see every earlier insert.
const LOCK_USER = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

interface WriteArgs {
  input: SendAgentMessageInput;
  msg: AgentMessageToolInput;
  recipientId: string;
  priority: string;
  ids: { messageId: string; eventId: string };
}

/** The row's derived lineage: thread, correlation id and hop. */
interface Lineage {
  threadId: string;
  correlationId: string;
  hop: number;
  inReplyTo: string | null;
}

function lineageOf(w: WriteArgs, scope: Scope): Lineage {
  const { messageId } = w.ids;
  return {
    threadId: scope.replyThreadId ?? messageId,
    correlationId: scope.correlationId ?? messageId,
    hop: scope.correlationId === null ? 0 : scope.hop + 1,
    inReplyTo: w.msg.in_reply_to ?? null,
  };
}

async function insertEvent(client: pg.PoolClient, w: WriteArgs, l: Lineage): Promise<void> {
  const { input, recipientId, priority, ids } = w;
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
    idempotencyKey: requestId,
    hop,
    senderTaskId: taskId,
    priority,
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
    ...[priority, ids.eventId],
  ]);
  if (inserted.rowCount === 0) return false;
  await insertEvent(client, w, l);
  return true;
}

/** Insert one message under the caps, inside the per-user locked transaction. */
async function writeLocked(
  client: pg.PoolClient,
  deps: AgentMessageDeps,
  w: WriteArgs,
  scope: Scope,
): Promise<SendAgentMessageResult> {
  const { userId, senderAgentId, requestId } = w.input;
  await client.query(LOCK_USER, [userId]);
  const existing = await client.query<{ id: string }>(SELECT_EXISTING, [
    ...[userId, senderAgentId, requestId],
  ]);
  const first = existing.rows[0]?.id;
  if (first !== undefined) return { status: 'sent', messageId: first, duplicate: true };
  const cap = await exceededCap(client, w.input, deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS);
  if (cap !== undefined) {
    const dropped = droppedPayload(w, scope, cap);
    await recordDropped(client, deps.newId, dropped);
    logCapped(deps.logger, dropped);
    return capRefusal(cap);
  }
  const created = await insertMessage(client, w, scope);
  return created
    ? { status: 'sent', messageId: w.ids.messageId, duplicate: false }
    : rejected('message could not be sent');
}

/**
 * Write once per (user, sender, request id); a repeat returns the first message id without
 * counting against the caps. Under the per-user lock a send over the fan-out or hourly cap
 * writes an agent.message.dropped event instead of the message.
 */
async function writeMessage(
  deps: AgentMessageDeps,
  w: WriteArgs,
  scope: Scope,
): Promise<SendAgentMessageResult> {
  return withUserContext(deps.pool, w.input.userId, (client) =>
    writeLocked(client, deps, w, scope),
  );
}

/** Refuse a send whose hop exceeds the limit: an agent.message.dropped event, no message row. */
async function refuseHop(
  deps: AgentMessageDeps,
  w: Pick<WriteArgs, 'input' | 'recipientId'>,
  scope: Scope,
  cap: Cap,
): Promise<SendAgentMessageResult> {
  const dropped = droppedPayload(w, scope, cap);
  await withUserContext(deps.pool, w.input.userId, (c) => recordDropped(c, deps.newId, dropped));
  logCapped(deps.logger, dropped);
  return capRefusal(cap);
}

async function propose(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  recipientId: string,
  args: Uint8Array,
): Promise<ActionOutcome> {
  return deps.guard.proposeAction({
    requestId: input.requestId,
    taskId: input.taskId,
    agentId: input.senderAgentId,
    definitionVersion: input.definitionVersion,
    kind: ActionKind.MESSAGE,
    toolRef: AGENT_MESSAGE_TOOL_REF,
    arguments: args,
    destination: `agent:${recipientId}`,
    credentialHandle: '',
    taint: [],
    justification: '',
  });
}

/** The non-ALLOW outcomes as results; undefined on ALLOW. */
function refusal(out: ActionOutcome): SendAgentMessageResult | undefined {
  if (out.outcome === Outcome.ALLOW) return undefined;
  if (out.outcome === Outcome.ASK) {
    return out.approvalId === ''
      ? rejected('approval unavailable')
      : { status: 'awaiting_approval', approvalId: out.approvalId };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  return rejected(`message not permitted (${name}): ${out.reason}`);
}

/**
 * Build the sendAgentMessage activity: validate the model input, resolve the recipient handle
 * (owner-scoped), refuse a message over the hop limit (before the Guard; no row), ask the Guard
 * (MESSAGE, arguments carry only a text hash), then on ALLOW write
 * the immutable message row and its untrusted agent.message event in one RLS-scoped
 * transaction. Retries with the same requestId return the first message id and write nothing.
 * @param deps - pool, registry, Guard client and id generator.
 */
export function createSendAgentMessage(
  deps: AgentMessageDeps,
): (input: SendAgentMessageInput) => Promise<SendAgentMessageResult> {
  return async (input) => {
    const parsed = agentMessageToolInputSchema.safeParse(input.input);
    if (!parsed.success) return rejected('invalid send_agent_message input');
    const msg = parsed.data;
    const recipientId = await resolveRecipient(deps, input.userId, msg.recipient);
    if (recipientId === undefined) return rejected('unknown recipient agent');
    if (recipientId === input.senderAgentId) return rejected('cannot send a message to yourself');
    const scope = await withUserContext(deps.pool, input.userId, (c) => loadScope(c, input, msg));
    if (scope === undefined) return rejected('unknown task or in_reply_to message');
    const maxHops = (deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
    const hopCap: Cap = { reason: 'hop_limit', limit: maxHops };
    if (nextHop(scope) > maxHops) return refuseHop(deps, { input, recipientId }, scope, hopCap);
    const priority = msg.priority ?? DEFAULT_PRIORITY;
    const out = await propose(deps, input, recipientId, guardArguments(recipientId, msg, priority));
    const refused = refusal(out);
    if (refused !== undefined) return refused;
    const ids = { messageId: deps.newId(), eventId: deps.newId() };
    return writeMessage(deps, { input, msg, recipientId, priority, ids }, scope);
  };
}
