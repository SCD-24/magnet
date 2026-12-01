import { withUserContext } from '@magnet/db';
import { DELEGATION_WAIT_MINUTES, EVENT_TYPES, originField } from '@magnet/runtime-contracts';
import type {
  CollectDelegationResultInput,
  CollectDelegationResultResult,
  OriginEntry,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { frameAgentMessage } from './agent-message-frame.js';
import { deriveRequestId } from './agent-message-recipients.js';
import { writeReturnMessage } from './agent-message-write.js';
import type { Lineage, WriteArgs } from './agent-message-write.js';
import { clipped } from './agent-reply-return.js';
import type { DelegationAgents } from './delegation.js';
import { replySchema } from './room-reply-subscriber.js';

const MAX_NAME_LENGTH = 64;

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

// What a child that was cancelled at the wait limit had done: its tool.outcome rows carry only the
// tool, the action and a status (never an input or a result), so nothing a page or a file said
// can ride along. The last row and the counts come from one scan of the child's own rows.
const SELECT_PROGRESS = `SELECT payload->>'toolRef' AS tool_ref, payload->>'action' AS action,
    payload->>'status' AS status, count(*) OVER () AS total,
    count(*) FILTER (WHERE payload->>'status' = 'ok') OVER () AS ok
  FROM event_log.event
  WHERE task_id = $1 AND type = '${EVENT_TYPES.toolOutcome}'
  ORDER BY id DESC LIMIT 1`;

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

/** The fixed error result for a child that did not complete (never its error text). */
function failure(
  handle: string,
  outcome: 'failed' | 'timed_out',
  progress = '',
): CollectDelegationResultResult {
  const content =
    outcome === 'failed'
      ? `@${handle} could not complete the task (failed)`
      : `@${handle} did not finish within ${String(DELEGATION_WAIT_MINUTES)} minutes; the task was cancelled${progress}`;
  return { content, isError: true };
}

interface ProgressRow {
  tool_ref: string | null;
  action: string | null;
  status: string | null;
  total: string | number;
  ok: string | number;
}

/** A tool name kept to the characters a tool ref and action use, so it cannot carry a sentence. */
function plainName(value: string | null): string {
  const name = (value ?? '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, MAX_NAME_LENGTH);
  return name === '' ? 'unknown' : name;
}

/**
 * One sentence on how far a cancelled child got, from its tool.outcome rows: how many tool calls
 * finished, how many of those succeeded and which was the last. Empty when it finished none or
 * the rows cannot be read: the fixed text alone is then the answer, as before.
 */
async function progressOf(pool: pg.Pool, input: CollectDelegationResultInput): Promise<string> {
  try {
    const row = await withUserContext(pool, input.userId, async (c) => {
      const res = await c.query<ProgressRow>(SELECT_PROGRESS, [input.childTaskId]);
      return res.rows[0];
    });
    if (row === undefined) return '';
    const [total, ok] = [Number(row.total), Number(row.ok)];
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(ok)) return '';
    const last = `${plainName(row.tool_ref)} ${plainName(row.action)} (${plainName(row.status)})`;
    return `. Before it was cancelled it finished ${String(total)} tool calls (${String(ok)} ok); the last was ${last}. Its own words and results are not returned.`;
  } catch {
    return '';
  }
}

/** The child's final reply; undefined when it has none or it names another task or agent. */
async function loadReply(
  pool: pg.Pool,
  input: CollectDelegationResultInput,
): Promise<ChildReply | undefined> {
  const payload = await withUserContext(pool, input.userId, async (c) => {
    const res = await c.query<{ payload: unknown }>(SELECT_REPLY, [input.childTaskId]);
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

/**
 * Build the collectDelegationResult activity. A failed or timed-out child returns a fixed error
 * text (never the child's error). A completed child's last agent.reply must name the child task
 * and delegate (otherwise it is refused as a failure); its text is written once as the
 * delegation_result row (sender the delegate, recipient the coordinator, in the coordinator's
 * thread, in reply to the delegation; no caps and no wake) and returned framed as untrusted
 * data, carrying the reply's taint. A timed-out child's text adds one fixed-format sentence of
 * progress (tool call counts and the last tool and action, from tool.outcome rows only).
 * @param deps - pool, registry and id generator.
 */
export function collectDelegationResult(
  deps: DelegationResultDeps,
): (input: CollectDelegationResultInput) => Promise<CollectDelegationResultResult> {
  return async (input) => {
    const handle = await handleOf(deps, input);
    if (input.outcome === 'timed_out') {
      return failure(handle, input.outcome, await progressOf(deps.pool, input));
    }
    if (input.outcome !== 'completed') return failure(handle, input.outcome);
    const reply = await loadReply(deps.pool, input);
    const delegation = reply === undefined ? undefined : await loadDelegation(deps.pool, input);
    if (reply === undefined || delegation === undefined) return failure(handle, 'failed');
    const lineage = lineageOf(input, delegation);
    const args = writeArgsOf(deps, input, reply);
    const written = await writeReturnMessage(deps.pool, { args, lineage });
    const content = frameAgentMessage({
      ...{ senderAgentId: input.recipientAgentId, senderHandle: handle, hop: lineage.hop },
      ...{ text: reply.text, messageId: written.messageId, kind: 'delegation_result' },
    });
    return { content, isError: false, taint: reply.taint, ...originField(reply.origin) };
  };
}
