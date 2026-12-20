import { withUserContext } from '@magnet/db';
import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  MAX_AGENT_MESSAGE_TEXT_BYTES,
  originField,
  taskCancelledPayloadSchema,
  taskFailedPayloadSchema,
} from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  AgentMessageEventPayload,
  OriginEntry,
  SendAgentMessageInput,
  TaskCancelReason,
} from '@magnet/runtime-contracts';
import { deriveRequestId } from './agent-message-recipients.js';
import { writeReturnMessage } from './agent-message-write.js';
import type { Lineage, WriteArgs } from './agent-message-write.js';
import { guardAgentWakeClosed, recordWakeHeld } from './agent-wake.js';
import type { WakeVerdict } from './agent-wake.js';
import { returnSourceOf } from './agent-reply-source.js';
import { alertsOf } from './guard-error.js';
import { replySchema } from './room-reply-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { EventSubscriberSpec, Subscriber, SubscriberDeps } from './subscriber.js';
import { isThreadArchived } from './thread-archived.js';

export const AGENT_REPLY_RETURN_CURSOR_NAME = 'agent-reply-return';
export const TASK_FAILED_RETURN_CURSOR_NAME = 'agent-reply-return-failed';

export const TASK_CANCELLED_RETURN_CURSOR_NAME = 'agent-reply-return-cancelled';

const SELECT_REPLIES = selectEventsSql(EVENT_TYPES.agentReply, 'untrusted');
const SELECT_FAILURES = selectEventsSql(EVENT_TYPES.taskFailed, 'system');
const SELECT_CANCELLATIONS = selectEventsSql(EVENT_TYPES.taskCancelled, 'system');

const SELECT_ANSWERED = `SELECT 1 FROM runtime.agent_message
  WHERE sender_task_id = $1 AND in_reply_to = $2 LIMIT 1`;

const LATER_ANSWER_LINE = (handle: string): string =>
  `Later answer from @${handle} to the task you delegated (after a wait):`;

interface Answer {
  taskId: string;
  agentId: string;
  taint: readonly string[];
  origin?: readonly OriginEntry[];
  text?: string;
  cancelled?: TaskCancelReason;
}

interface Return {
  row: EventRow;
  answer: Answer;
  text: string;
  source: AgentMessageEventPayload;
  sourceEventId: string;
  definitionVersion: string;
  continuation: boolean;
}

function replyAnswer(row: EventRow): Answer | undefined {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.via !== undefined) return undefined;
  const { taskId, agentId, text, taint, origin } = parsed.data;
  return { taskId, agentId, text, taint: taint ?? [], ...originField(origin) };
}

function failedAnswer(row: EventRow): Answer | undefined {
  const parsed = taskFailedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.agentId === undefined) return undefined;
  return { taskId: parsed.data.taskId, agentId: parsed.data.agentId, taint: [] };
}

function cancelledAnswer(row: EventRow): Answer | undefined {
  const parsed = taskCancelledPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  const { taskId, agentId, reason } = parsed.data;
  return { taskId, agentId, taint: [], cancelled: reason };
}

function noticeOf(handle: string, answer: Answer): string {
  return answer.cancelled === undefined
    ? `@${handle} could not answer (the task failed).`
    : `@${handle} did not answer: its task was cancelled (${answer.cancelled}).`;
}

async function answered(
  deps: RoutingDeps,
  row: EventRow,
  taskId: string,
  messageId: string,
): Promise<boolean> {
  return withUserContext(deps.pool, row.user_id, async (c) => {
    const res = await c.query(SELECT_ANSWERED, [taskId, messageId]);
    return res.rows.length > 0;
  });
}

async function handleOf(deps: RoutingDeps, row: EventRow, agentId: string): Promise<string> {
  try {
    return (await deps.agents.getAgent({ userId: row.user_id, agentId })).handle ?? agentId;
  } catch {
    return agentId;
  }
}

const CONTINUATION_MASK = 0xc0;
const CONTINUATION_TAG = 0x80;

export function clipped(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_AGENT_MESSAGE_TEXT_BYTES) return text;
  let end = MAX_AGENT_MESSAGE_TEXT_BYTES;
  while (end > 0 && ((bytes[end] ?? 0) & CONTINUATION_MASK) === CONTINUATION_TAG) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

async function textOf(
  deps: RoutingDeps,
  row: EventRow,
  answer: Answer,
  continuation: boolean,
): Promise<string> {
  const handle = await handleOf(deps, row, answer.agentId);
  const body = answer.text ?? noticeOf(handle, answer);
  return continuation ? clipped(`${LATER_ANSWER_LINE(handle)}\n\n${body}`) : clipped(body);
}

async function returnOf(
  deps: RoutingDeps,
  row: EventRow,
  answer: Answer,
): Promise<Return | undefined> {
  const found = await returnSourceOf(deps, row, answer);
  if (found === undefined) return undefined;
  if (await answered(deps, row, answer.taskId, found.source.messageId)) return undefined;
  const text = await textOf(deps, row, answer, found.continuation);
  return { row, answer, text, ...found };
}

function lineageOf(r: Return): Lineage {
  const { source } = r;
  return {
    threadId: source.senderThreadId ?? source.threadId,
    correlationId: source.correlationId,
    hop: source.hop + 1,
    inReplyTo: source.messageId,
  };
}

function requestIdOf(r: Return): string {
  return deriveRequestId(r.sourceEventId, r.source.senderAgentId);
}

function droppedOf(
  r: Return,
  why: { reason: AgentMessageDroppedPayload['reason']; limit: number; approvalId?: string },
): AgentMessageDroppedPayload {
  const { threadId, correlationId, hop } = lineageOf(r);
  return {
    ...{ reason: why.reason, stage: 'delivery', userId: r.row.user_id, messageId: r.row.id },
    ...{ senderAgentId: r.answer.agentId, recipientAgentId: r.source.senderAgentId },
    ...{ senderTaskId: r.answer.taskId, correlationId, threadId, hop, limit: why.limit },
    ...(why.approvalId === undefined ? {} : { approvalId: why.approvalId }),
  };
}

function hopOver(deps: RoutingDeps, r: Return): number | undefined {
  const maxHops = (deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  return lineageOf(r).hop > maxHops ? maxHops : undefined;
}

function proposeReturn(deps: RoutingDeps, r: Return): Promise<WakeVerdict> {
  const { row, answer, source } = r;
  return guardAgentWakeClosed(
    deps.guard,
    {
      ...{ userId: row.user_id, senderAgentId: answer.agentId, senderTaskId: answer.taskId },
      ...{ requestId: requestIdOf(r), recipientId: source.senderAgentId },
      ...{ definitionVersion: r.definitionVersion, taint: answer.taint, text: r.text },
      inReplyTo: source.messageId,
    },
    deps.logger,
    alertsOf(deps),
  );
}

async function holdReturn(
  deps: RoutingDeps,
  r: Return,
  verdict: Extract<WakeVerdict, { allowed: false }>,
): Promise<void> {
  const { reason } = verdict;
  const approvalId = reason === 'taint_held' ? verdict.outcome?.approvalId : undefined;
  await recordWakeHeld(
    deps,
    droppedOf(r, { reason, limit: 0, ...(approvalId ? { approvalId } : {}) }),
  );
}

function writeArgsOf(deps: RoutingDeps, r: Return): WriteArgs {
  const { row, answer, source } = r;
  const input: SendAgentMessageInput = {
    ...{ userId: row.user_id, taskId: answer.taskId, senderAgentId: answer.agentId },
    ...{ definitionVersion: r.definitionVersion, requestId: requestIdOf(r), input: {} },
    threadId: source.threadId,
    ...(answer.taint.length === 0 ? {} : { taint: [...answer.taint] }),
    ...originField(answer.origin),
  };
  const messageId = deps.newId();
  return {
    ...{ input, msg: { text: r.text, in_reply_to: source.messageId } },
    ...{ recipientId: source.senderAgentId, priority: 'normal', roomId: null },
    ids: { messageId, eventId: deps.newId(), rootId: messageId },
  };
}

async function writeReturn(deps: RoutingDeps, r: Return): Promise<void> {
  const res = await writeReturnMessage(deps.pool, {
    args: writeArgsOf(deps, r),
    lineage: lineageOf(r),
  });
  const what = { event: 'agent_reply.returned', eventId: r.row.id, messageId: res.messageId };
  const who = { senderAgentId: r.answer.agentId, recipientAgentId: r.source.senderAgentId };
  deps.logger.info({ ...what, ...who, duplicate: res.duplicate }, 'answer returned to sender');
}

async function returnAnswer(deps: RoutingDeps, row: EventRow, answer: Answer): Promise<void> {
  const r = await returnOf(deps, row, answer);
  if (r === undefined) return;
  const { threadId } = lineageOf(r);
  if (await isThreadArchived(deps.pool, row.user_id, threadId)) {
    deps.logger.info(
      {
        event: 'agent_reply.thread_archived',
        eventId: row.id,
        senderAgentId: r.source.senderAgentId,
      },
      'answer not returned: the sender thread is archived',
    );
    return;
  }
  const limit = hopOver(deps, r);
  if (limit !== undefined) {
    await recordWakeHeld(deps, droppedOf(r, { reason: 'hop_limit', limit }));
    return;
  }
  const verdict = await proposeReturn(deps, r);
  if (verdict.allowed) await writeReturn(deps, r);
  else await holdReturn(deps, r, verdict);
}

export async function returnApprovedAnswer(
  deps: RoutingDeps,
  replyRow: EventRow,
): Promise<boolean> {
  const answer = replyAnswer(replyRow);
  if (answer === undefined || (await returnSourceOf(deps, replyRow, answer)) === undefined)
    return false;
  await returnAnswer(deps, replyRow, answer);
  return true;
}

async function abandonAnswer(deps: RoutingDeps, row: EventRow, answer: Answer): Promise<void> {
  const r = await returnOf(deps, row, answer);
  if (r === undefined || hopOver(deps, r) !== undefined) return;
  await recordWakeHeld(deps, droppedOf(r, { reason: 'guard_unavailable', limit: 0 }));
}

function returnSpec(
  cursorName: string,
  query: { selectSql: string; type: string },
  answerOf: (row: EventRow) => Answer | undefined,
): EventSubscriberSpec {
  return {
    cursorName,
    selectSql: query.selectSql,
    types: [query.type],
    handle: async (deps, row) => {
      const answer = answerOf(row);
      if (answer !== undefined) await returnAnswer(deps, row, answer);
    },
    abandon: async (deps, row) => {
      const answer = answerOf(row);
      if (answer !== undefined) await abandonAnswer(deps, row, answer);
    },
  };
}

export function createAgentReplyReturnSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(
    deps,
    returnSpec(
      AGENT_REPLY_RETURN_CURSOR_NAME,
      { selectSql: SELECT_REPLIES, type: EVENT_TYPES.agentReply },
      replyAnswer,
    ),
  );
}

export function createTaskFailedReturnSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(
    deps,
    returnSpec(
      TASK_FAILED_RETURN_CURSOR_NAME,
      { selectSql: SELECT_FAILURES, type: EVENT_TYPES.taskFailed },
      failedAnswer,
    ),
  );
}

export function createTaskCancelledReturnSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(
    deps,
    returnSpec(
      TASK_CANCELLED_RETURN_CURSOR_NAME,
      { selectSql: SELECT_CANCELLATIONS, type: EVENT_TYPES.taskCancelled },
      cancelledAnswer,
    ),
  );
}
