import { withUserContext } from '@magnet/db';
import {
  AGENT_MESSAGE_TOOL_INPUT_SCHEMA,
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_MESSAGE_TOOL_REF,
  DEFAULT_AGENT_MESSAGE_LIMITS,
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
import { LOCK_USER, SELECT_EXISTING, insertMessage, lineageOf } from './agent-message-write.js';
import type { Scope, WriteArgs } from './agent-message-write.js';
import { archivedOn } from './thread-archived.js';

export type { MessageProposal } from './agent-message-guard.js';
export { writeReturnMessage } from './agent-message-write.js';

const DEFAULT_PRIORITY = 'normal';
const TOOL_DESCRIPTION =
  "Send a message to another of the user's own agents. The recipient is addressed by handle " +
  'and handles the message as a separate task. Its answer comes back to you as a new message ' +
  'in this conversation, not in this turn.';
const RLS_VIOLATION = '42501';
const REPLY_ARCHIVED =
  'the conversation this message replies to was archived by the user; no message was sent';

export interface AgentMessageDeps {
  pool: pg.Pool;
  agents: HandleResolver;
  guard: GuardClient;
  newId: () => string;
  limits?: AgentMessageLimits;
  logger?: CapLogger;
  alerts?: AlertRecorder;
}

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

interface ParentRow {
  thread_id: string;
  sender_agent_id: string;
  recipient_agent_id: string;
  sender_thread_id: string | null;
}

const PARENT_SQL = `SELECT m.thread_id, m.sender_agent_id, m.recipient_agent_id, e.payload->>'senderThreadId' AS sender_thread_id
    FROM runtime.agent_message m LEFT JOIN event_log.event e ON e.id = m.event_id
   WHERE m.id = $1 AND (m.sender_agent_id = $2 OR m.recipient_agent_id = $2)`;

function inheritedThread(p: ParentRow, senderId: string, recipientId: string): string | undefined {
  if (p.recipient_agent_id === senderId && p.sender_agent_id === recipientId) {
    return p.sender_thread_id ?? p.thread_id;
  }
  if (p.sender_agent_id === senderId && p.recipient_agent_id === recipientId) return p.thread_id;
  return undefined;
}

async function loadScope(
  client: pg.PoolClient,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  recipientId: string,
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
  const parent = await client.query<ParentRow>(PARENT_SQL, [msg.in_reply_to, input.senderAgentId]);
  const p = parent.rows[0];
  if (p === undefined) return undefined;
  return { ...base, replyThreadId: inheritedThread(p, input.senderAgentId, recipientId) };
}

async function loadScopeChecked(
  client: pg.PoolClient,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  recipientId: string,
): Promise<{ scope: Scope | undefined; archived: boolean }> {
  const scope = await loadScope(client, input, msg, recipientId);
  const thread = scope?.replyThreadId;
  if (thread === undefined) return { scope, archived: false };
  return { scope, archived: await archivedOn(client, input.userId, thread) };
}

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
    if (!(await insertMessage(client, w, lineageOf(w, scope))))
      throw new Error('message could not be sent');
  }
  return { status: 'sent', messageId: first.ids.messageId, duplicate: false };
}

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

async function askGuard(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  plan: SendPlan,
): Promise<SendAgentMessageResult | undefined> {
  const priority = msg.priority ?? DEFAULT_PRIORITY;
  for (const target of plan.targets) {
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

async function sendPlanned(
  deps: AgentMessageDeps,
  input: SendAgentMessageInput,
  msg: AgentMessageToolInput,
  plan: SendPlan,
): Promise<SendAgentMessageResult> {
  const recipientId = plan.targets[0]?.id ?? '';
  const { scope, archived } = await withUserContext(deps.pool, input.userId, (c) =>
    loadScopeChecked(c, input, msg, recipientId),
  );
  if (scope === undefined) return rejected('unknown task or in_reply_to message');
  if (archived) return rejected(REPLY_ARCHIVED);
  const maxHops = (deps.limits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  const hopCap: Cap = { reason: 'hop_limit', limit: maxHops };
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

export function createSendAgentMessage(
  deps: AgentMessageDeps,
): (input: SendAgentMessageInput) => Promise<SendAgentMessageResult> {
  return async (input) => {
    const parsed = agentMessageToolInputSchema.safeParse(input.input);
    if (!parsed.success) return rejected('invalid send_agent_message input');
    const msg = parsed.data;
    const inRoom = await refuseInRoom(deps.pool, input);
    if (inRoom !== undefined) return inRoom;
    const plan = await planDirect(deps.agents, input, msg);
    if ('status' in plan) return plan;
    return sendPlanned(deps, input, msg, plan);
  };
}
