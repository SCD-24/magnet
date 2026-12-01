import { withUserContext } from '@magnet/db';
import { DELEGATION_WAIT_MINUTES, EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type {
  CollectDelegationResultInput,
  CollectDelegationResultResult,
  OriginEntry,
  TaskFailureCode,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import { progressOf } from './delegation-progress.js';
import { deriveRequestId } from './agent-message-recipients.js';
import { cancelledAfterWrapUpLine, wasAskedToWrapUp, wrappedUpLine } from './wrap-up-flag.js';
import { writeReturnMessage } from './agent-message-write.js';
import type { Lineage, WriteArgs } from './agent-message-write.js';
import { clipped } from './agent-reply-return.js';
import type { DelegationAgents } from './delegation.js';
import { replySchema } from './room-reply-subscriber.js';

/** Dependencies of the collectDelegationResult activity. */
export interface DelegationResultDeps {
  pool: pg.Pool;
  /** Owner-scoped handle lookup of the delegate, when the workflow names none. */
  agents: Pick<DelegationAgents, 'getAgent'>;
  newId: () => string;
}

/** The delegate's final answer, read from its agent.reply event. */
interface ChildReply {
  text: string;
  taint: string[];
  origin?: OriginEntry[];
}

/** The delegation row the result answers. */
interface Delegation {
  correlationId: string;
  hop: number;
  /** The coordinator's thread, recorded on the delegation event; null on a row without it. */
  senderThreadId: string | null;
}

// The child's last reply is its final answer; the task_id column scopes it to the child task. A
// room post of the child has the same type and column but is not an answer.
const SELECT_REPLY = `SELECT payload FROM event_log.event
  WHERE task_id = $1 AND type = '${EVENT_TYPES.agentReply}' AND trust = 'untrusted'
    AND payload->>'via' IS NULL
  ORDER BY id DESC LIMIT 1`;

// The child's last reply when it was written at or after the wrap-up request, so an ordinary reply
// from before the request is never passed off as the answer to it. Same filters as SELECT_REPLY. One
// statement, so occurred_at (the worker's now()) and wrap_up_requested_at (now() of requestWrapUp)
// are compared by the database, never by this process's clock. Read-only.
const SELECT_AFTER_WRAP_UP = `SELECT e.payload FROM event_log.event e
  JOIN runtime.task t ON t.id = e.task_id AND e.user_id = t.user_id
  WHERE e.task_id = $1 AND e.type = '${EVENT_TYPES.agentReply}' AND e.trust = 'untrusted'
    AND e.payload->>'via' IS NULL
    AND t.wrap_up_requested_at IS NOT NULL AND e.occurred_at >= t.wrap_up_requested_at
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;

const SELECT_DELEGATION = `SELECT m.correlation_id, m.hop, e.payload->>'senderThreadId' AS sender_thread_id
  FROM runtime.agent_message m LEFT JOIN event_log.event e ON e.id = m.event_id
  WHERE m.id = $1 AND m.sender_agent_id = $2 AND m.recipient_agent_id = $3
    AND m.kind = 'delegation'`;

/** The delegate as named to the coordinator: its handle, else its id. */
async function handleOf(
  deps: DelegationResultDeps,
  input: CollectDelegationResultInput,
): Promise<string> {
  const given = input.recipientHandle?.replace(/^@/, '') ?? '';
  if (given !== '') return given;
  try {
    const agent = await deps.agents.getAgent({
      userId: input.userId,
      agentId: input.recipientAgentId,
    });
    return agent.handle?.replace(/^@/, '') || input.recipientAgentId;
  } catch {
    return input.recipientAgentId;
  }
}

// runtime_service reads task.failed across tenants (runtime_subscriber_read), so the user is
// filtered here too. Only the code is selected: the error text never leaves the database.
const SELECT_FAILURE_CODE = `SELECT payload->>'code' AS code FROM event_log.event
  WHERE task_id = $1 AND user_id = $2 AND type = '${EVENT_TYPES.taskFailed}' AND trust = 'system'
  ORDER BY id DESC LIMIT 1`;

// The only words a failure code adds to the parent's text; a Map, so no other string matches.
const FAILURE_PHRASES: ReadonlyMap<unknown, string> = new Map<TaskFailureCode, string>([
  ['too_many_tools', 'it has more tools than one model call allows'],
  ['provider', 'the model provider did not answer'],
  ['auth', 'the model provider rejected its credentials'],
]);

/**
 * What follows "failed" for a failed child: `: <fixed phrase>` chosen by its task.failed code.
 * Empty for any other code, without such an event, or when the read fails: the text is then as
 * before and collecting the result never fails here.
 * @param pool - the pool (read under the user's context).
 * @param userId - the owner of the task.
 * @param childTaskId - the child's task.
 */
export async function failureDetail(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<string> {
  try {
    const code = await withUserContext(pool, userId, async (c) => {
      const res = await c.query<{ code: unknown }>(SELECT_FAILURE_CODE, [childTaskId, userId]);
      return res.rows[0]?.code;
    });
    const phrase = FAILURE_PHRASES.get(code);
    return phrase === undefined ? '' : `: ${phrase}`;
  } catch {
    return '';
  }
}

/**
 * The fixed error result for a child that did not complete (never its error text). `detail` is the
 * failureDetail of a failed child, or the progress sentence of a timed-out one.
 */
function failure(
  handle: string,
  outcome: 'failed' | 'timed_out',
  detail = '',
  asked = false,
): CollectDelegationResultResult {
  const cancelled = asked
    ? 'it was asked to wrap up first, then the task was cancelled'
    : 'the task was cancelled';
  const content =
    outcome === 'failed'
      ? `@${handle} could not complete the task (failed${detail})`
      : `@${handle} did not finish within ${String(DELEGATION_WAIT_MINUTES)} minutes; ${cancelled}${detail}`;
  return { content, isError: true };
}

/** The child's final reply; undefined when it has none or it names another task or agent. */
async function loadReply(
  pool: pg.Pool,
  input: CollectDelegationResultInput,
  sql = SELECT_REPLY,
): Promise<ChildReply | undefined> {
  const payload = await withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{ payload: unknown }>(sql, [input.childTaskId]);
    return res.rows[0]?.payload;
  });
  const parsed = replySchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const { taskId, agentId, text, taint, origin } = parsed.data;
  if (taskId !== input.childTaskId || agentId !== input.recipientAgentId) return undefined;
  return { text: clipped(text), taint: taint ?? [], ...originField(origin) };
}

/** The coordinator's delegation row to this delegate; undefined when there is none. */
async function loadDelegation(
  pool: pg.Pool,
  input: CollectDelegationResultInput,
): Promise<Delegation | undefined> {
  return withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{
      correlation_id: string;
      hop: number;
      sender_thread_id: string | null;
    }>(SELECT_DELEGATION, [input.messageId, input.senderAgentId, input.recipientAgentId]);
    const row = res.rows[0];
    if (row === undefined) return undefined;
    return {
      correlationId: row.correlation_id,
      hop: row.hop,
      senderThreadId: row.sender_thread_id,
    };
  });
}

/** The result row's lineage: the coordinator's thread, in reply to the delegation. */
function lineageOf(input: CollectDelegationResultInput, d: Delegation): Lineage {
  return {
    threadId: input.threadId ?? d.senderThreadId ?? input.messageId,
    correlationId: d.correlationId,
    hop: d.hop + 1,
    inReplyTo: input.messageId,
  };
}

/** The result row: sent by the delegate's task, once per child task. */
function writeArgsOf(
  deps: DelegationResultDeps,
  input: CollectDelegationResultInput,
  reply: ChildReply,
): WriteArgs {
  const messageId = deps.newId();
  return {
    input: {
      ...{ userId: input.userId, taskId: input.childTaskId, senderAgentId: input.recipientAgentId },
      ...{ definitionVersion: '', input: {} },
      requestId: deriveRequestId(input.childTaskId, input.senderAgentId),
      // The child thread (the delegation message id) is where the delegate ran.
      threadId: input.messageId,
      ...(reply.taint.length === 0 ? {} : { taint: reply.taint }),
      ...originField(reply.origin),
    },
    msg: { text: reply.text, in_reply_to: input.messageId },
    ...{ recipientId: input.senderAgentId, priority: 'normal', roomId: null },
    ids: { messageId, eventId: deps.newId(), rootId: messageId },
    kind: 'delegation_result',
  };
}

/** The result of a completed child: its reply written once and returned framed, with the wrap-up line when asked. */
async function completedResult(
  deps: DelegationResultDeps,
  input: CollectDelegationResultInput,
  handle: string,
): Promise<CollectDelegationResultResult> {
  const reply = await loadReply(deps.pool, input);
  const delegation = reply === undefined ? undefined : await loadDelegation(deps.pool, input);
  if (reply === undefined || delegation === undefined) return failure(handle, 'failed');
  const lineage = lineageOf(input, delegation);
  const written = await writeReturnMessage(deps.pool, {
    args: writeArgsOf(deps, input, reply),
    lineage,
  });
  const framedReply = frameAgentMessage({
    ...{ senderAgentId: input.recipientAgentId, senderHandle: handle, hop: lineage.hop },
    ...{ text: reply.text, messageId: written.messageId, kind: 'delegation_result' },
  });
  const content = (await wasAskedToWrapUp(deps.pool, input.userId, input.childTaskId))
    ? `${wrappedUpLine(handle)}\n${framedReply}`
    : framedReply;
  return { content, isError: false, taint: reply.taint, ...originField(reply.origin) };
}

/**
 * The reply of a child that was asked to wrap up and was cancelled anyway, framed like a completed
 * one under a fixed platform line; still an error, so the parent never counts it as a finished task.
 * Reads only (no delegation_result row: the child's task ends cancelled and nothing else writes one
 * for it, so a retry returns the same text). Undefined, so the fixed timeout text stands, when there
 * is no such reply, no delegation row, or any read fails.
 */
async function handoverResult(
  deps: DelegationResultDeps,
  input: CollectDelegationResultInput,
  handle: string,
): Promise<CollectDelegationResultResult | undefined> {
  try {
    const reply = await loadReply(deps.pool, input, SELECT_AFTER_WRAP_UP);
    const delegation = reply === undefined ? undefined : await loadDelegation(deps.pool, input);
    if (reply === undefined || delegation === undefined) return undefined;
    const framedReply = frameAgentMessage({
      ...{ senderAgentId: input.recipientAgentId, senderHandle: handle },
      ...{ hop: lineageOf(input, delegation).hop, text: reply.text, kind: 'delegation_result' },
    });
    const content = `${cancelledAfterWrapUpLine(handle)}\n${framedReply}`;
    return { content, isError: true, taint: reply.taint, ...originField(reply.origin) };
  } catch {
    return undefined;
  }
}

/** The timed-out result: the child's reply after the wrap-up request when it wrote one, else the fixed text. */
async function timedOutResult(
  deps: DelegationResultDeps,
  input: CollectDelegationResultInput,
  handle: string,
): Promise<CollectDelegationResultResult> {
  const asked = await wasAskedToWrapUp(deps.pool, input.userId, input.childTaskId);
  const handover = asked ? await handoverResult(deps, input, handle) : undefined;
  if (handover !== undefined) return handover;
  const progress = await progressOf(deps.pool, input.userId, input.childTaskId);
  return failure(handle, 'timed_out', progress, asked);
}

/**
 * Build the collectDelegationResult activity. A failed or timed-out child returns a fixed error
 * text (never the child's error); a failed one may add a fixed phrase for its failure code. A
 * completed child's last agent.reply must name the child task
 * and delegate (otherwise it is refused as a failure); its text is written once as the
 * delegation_result row (sender the delegate, recipient the coordinator, in the coordinator's
 * thread, in reply to the delegation; no caps and no wake) and returned framed as untrusted
 * data, carrying the reply's taint. A timed-out child's text adds one fixed-format sentence of
 * progress (tool call counts and the last tool and action, from tool.outcome rows only). A child
 * that was asked to wrap up (its task's wrap_up_requested_at) gets a fixed platform line before its
 * framed result, or a changed cancel sentence when it timed out; the line never carries child text.
 * A timed-out child that was asked and had written a reply after the request returns that reply,
 * framed, with its taint and origin, under its own fixed line and as an error (#884).
 * @param deps - pool, registry and id generator.
 */
export function collectDelegationResult(
  deps: DelegationResultDeps,
): (input: CollectDelegationResultInput) => Promise<CollectDelegationResultResult> {
  return async (input) => {
    const handle = await handleOf(deps, input);
    if (input.outcome === 'timed_out') return timedOutResult(deps, input, handle);
    if (input.outcome === 'completed') return completedResult(deps, input, handle);
    const detail = await failureDetail(deps.pool, input.userId, input.childTaskId);
    return failure(handle, input.outcome, detail);
  };
}
