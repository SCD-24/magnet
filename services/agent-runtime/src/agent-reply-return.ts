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

/** Default cursor name of the agent.reply return router. */
export const AGENT_REPLY_RETURN_CURSOR_NAME = 'agent-reply-return';
/** Default cursor name of the task.failed return router. */
export const TASK_FAILED_RETURN_CURSOR_NAME = 'agent-reply-return-failed';

/** Default cursor name of the task.cancelled return router. */
export const TASK_CANCELLED_RETURN_CURSOR_NAME = 'agent-reply-return-cancelled';

const SELECT_REPLIES = selectEventsSql(EVENT_TYPES.agentReply, 'untrusted');
const SELECT_FAILURES = selectEventsSql(EVENT_TYPES.taskFailed, 'system');
const SELECT_CANCELLATIONS = selectEventsSql(EVENT_TYPES.taskCancelled, 'system');

const SELECT_ANSWERED = `SELECT 1 FROM runtime.agent_message
  WHERE sender_task_id = $1 AND in_reply_to = $2 LIMIT 1`;

/** The one fixed line that starts the return of a wake_when continuation's answer. */
const LATER_ANSWER_LINE = (handle: string): string =>
  `Later answer from @${handle} to the task you delegated (after a wait):`;

/** A finished task whose answer may go back to the agent that messaged it. */
interface Answer {
  taskId: string;
  agentId: string;
  /** The answering round's taint labels; empty for an untainted round or a failed task. */
  taint: readonly string[];
  /** Where the answering round read its content; display only. */
  origin?: readonly OriginEntry[];
  /** The reply text; undefined for a failed or cancelled task, which returns a fixed notice. */
  text?: string;
  /** Why the task was cancelled; set only for a cancelled task (fixed notice, never a reply). */
  cancelled?: TaskCancelReason;
}

/** A return to write: the answer, its text, and the direct message it answers. */
interface Return {
  row: EventRow;
  answer: Answer;
  text: string;
  source: AgentMessageEventPayload;
  sourceEventId: string;
  definitionVersion: string;
  /** The answer comes from a wake_when continuation of the task that was messaged. */
  continuation: boolean;
}

/** The answer an agent.reply event carries; undefined when it does not parse or is a room post. */
function replyAnswer(row: EventRow): Answer | undefined {
  const parsed = replySchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.via !== undefined) return undefined;
  const { taskId, agentId, text, taint, origin } = parsed.data;
  return { taskId, agentId, text, taint: taint ?? [], ...originField(origin) };
}

/** The answer a task.failed event stands for; undefined when it names no owner agent. */
function failedAnswer(row: EventRow): Answer | undefined {
  const parsed = taskFailedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.agentId === undefined) return undefined;
  // The fixed notice carries none of the task's content, so none of its taint (the task row's
  // inherited_taint stays with that task and is not copied onto the notice).
  return { taskId: parsed.data.taskId, agentId: parsed.data.agentId, taint: [] };
}

/** The answer a task.cancelled event stands for; undefined when it does not parse. */
function cancelledAnswer(row: EventRow): Answer | undefined {
  const parsed = taskCancelledPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  const { taskId, agentId, reason } = parsed.data;
  // Fixed notice: no content of the task, so no taint; the reason is the enum value only.
  return { taskId, agentId, taint: [], cancelled: reason };
}

/** The fixed body of a return that carries no reply: a cancelled or a failed task. */
function noticeOf(handle: string, answer: Answer): string {
  return answer.cancelled === undefined
    ? `@${handle} could not answer (the task failed).`
    : `@${handle} did not answer: its task was cancelled (${answer.cancelled}).`;
}

/** Whether the task already sent a message answering `messageId` (explicitly, or this return). */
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

/** The answering agent's handle, owner-scoped; its id on a miss or a failed lookup. */
async function handleOf(deps: RoutingDeps, row: EventRow, agentId: string): Promise<string> {
  try {
    return (await deps.agents.getAgent({ userId: row.user_id, agentId })).handle ?? agentId;
  } catch {
    return agentId;
  }
}

// UTF-8 continuation bytes are 10xxxxxx: (byte & mask) === tag.
const CONTINUATION_MASK = 0xc0;
const CONTINUATION_TAG = 0x80;

/** The text cut to the agent message size cap at a character boundary. */
export function clipped(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_AGENT_MESSAGE_TEXT_BYTES) return text;
  let end = MAX_AGENT_MESSAGE_TEXT_BYTES;
  // Back off continuation bytes so a multi-byte character is never split.
  while (end > 0 && ((bytes[end] ?? 0) & CONTINUATION_MASK) === CONTINUATION_TAG) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/**
 * The return text: the reply, or the fixed notice for a failed or cancelled task (never its error). A wake_when
 * continuation's return starts with one fixed line, so the delegator knows it is a later answer.
 */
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

/** The return this answer owes; undefined when it owes none or already went back. */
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

/** The return's lineage: the sender's thread, the same conversation, one hop further. */
function lineageOf(r: Return): Lineage {
  const { source } = r;
  return {
    threadId: source.senderThreadId ?? source.threadId,
    correlationId: source.correlationId,
    hop: source.hop + 1,
    inReplyTo: source.messageId,
  };
}

/** Stable per woken task (its source event) and recipient: a reply and a failure share it. */
function requestIdOf(r: Return): string {
  return deriveRequestId(r.sourceEventId, r.source.senderAgentId);
}

/** The agent.message.dropped payload for a return that was not written. */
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

/** The hop limit when the return is over it; undefined while it is within. */
function hopOver(deps: RoutingDeps, r: Return): number | undefined {
  const maxHops = (deps.agentMessageLimits ?? DEFAULT_AGENT_MESSAGE_LIMITS).maxHops;
  return lineageOf(r).hop > maxHops ? maxHops : undefined;
}

/** Ask the Policy Guard whether the answering task may message the original sender. */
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

/** Record a return the Guard did not clear; nothing is written. */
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

/** The write of the return message, sent as the answering task. */
function writeArgsOf(deps: RoutingDeps, r: Return): WriteArgs {
  const { row, answer, source } = r;
  const input: SendAgentMessageInput = {
    ...{ userId: row.user_id, taskId: answer.taskId, senderAgentId: answer.agentId },
    ...{ definitionVersion: r.definitionVersion, requestId: requestIdOf(r), input: {} },
    // The thread the answering task ran in: the source message's thread woke it.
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

/** Write the return; agent-message-subscriber delivers it and wakes the original sender. */
async function writeReturn(deps: RoutingDeps, r: Return): Promise<void> {
  const res = await writeReturnMessage(deps.pool, {
    args: writeArgsOf(deps, r),
    lineage: lineageOf(r),
  });
  const what = { event: 'agent_reply.returned', eventId: r.row.id, messageId: res.messageId };
  const who = { senderAgentId: r.answer.agentId, recipientAgentId: r.source.senderAgentId };
  deps.logger.info({ ...what, ...who, duplicate: res.duplicate }, 'answer returned to sender');
}

/**
 * Return one answer: over the hop limit it is recorded as dropped; the Guard decides the rest (a
 * held or denied return is recorded); a cleared one is written; one for an archived sender thread
 * is not written at all (and the Guard is not asked). An unreachable Guard throws, so the drain
 * retries the event.
 */
async function returnAnswer(deps: RoutingDeps, row: EventRow, answer: Answer): Promise<void> {
  const r = await returnOf(deps, row, answer);
  if (r === undefined) return;
  // The sender archived that chat (/archive, /rewind): nothing is written into it (#1214).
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

/**
 * Return an answer whose held return was approved: when `replyRow` answers a direct agent
 * message, the return is proposed again under the same request id (so the Guard answers from the
 * approval) and written once; a replay writes nothing new. Any other reply is left alone.
 * @param deps - routing dependencies.
 * @param replyRow - the agent.reply event the held return was recorded for.
 * @returns whether `replyRow` answers a direct agent message (false: e.g. a room reply).
 */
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

/** Give up on an answer whose Guard call kept failing: record guard_unavailable, write nothing. */
async function abandonAnswer(deps: RoutingDeps, row: EventRow, answer: Answer): Promise<void> {
  const r = await returnOf(deps, row, answer);
  if (r === undefined || hopOver(deps, r) !== undefined) return;
  await recordWakeHeld(deps, droppedOf(r, { reason: 'guard_unavailable', limit: 0 }));
}

/** A return router over one event type, reading each event's answer with `answerOf`. */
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

/**
 * Create the agent.reply return subscriber: when a task woken by a direct agent message (no room,
 * not itself a reply) finishes without answering that message, its reply text goes back to the
 * sender as an agent message in the sender's thread (hop + 1, same correlation, in reply to it).
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createAgentReplyReturnSubscriber(deps: SubscriberDeps): Subscriber {
  // A brand-new cursor starts at "now": replies from before this router existed are not returned.
  return createEventSubscriberFromNow(
    deps,
    returnSpec(
      AGENT_REPLY_RETURN_CURSOR_NAME,
      { selectSql: SELECT_REPLIES, type: EVENT_TYPES.agentReply },
      replyAnswer,
    ),
  );
}

/**
 * Create the task.failed return subscriber: when such a task fails instead, the sender gets a
 * fixed notice that the agent could not answer (never the error).
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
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

/**
 * Create the task.cancelled return subscriber: when such a task (woken by a direct agent message,
 * or a wake_when continuation of one) is cancelled instead of answering, the sender gets a fixed
 * notice with the cancel reason (never a reply). A delegated task's own cancel is not returned
 * here: delegate_task reports it. The cursor starts at "now": earlier cancels are not returned.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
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
