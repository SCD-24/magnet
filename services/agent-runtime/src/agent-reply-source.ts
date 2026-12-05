import { withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  WAKE_FIRED_EVENT,
  agentMessageEventPayloadSchema,
  wakeFiredSchema,
} from '@magnet/runtime-contracts';
import type { AgentMessageEventPayload } from '@magnet/runtime-contracts';
import type { EventRow, RoutingDeps } from './routing.js';

/** Most wake_when continuations followed up to the task that an agent message started. */
export const MAX_WAKE_CHAIN = 5;

// One task and the event that started it, read under the tenant's context and owner-scoped: the
// same user and the same agent at every step of a walk. Only an agent message from an agent
// (untrusted) or a wake_when firing (system) counts as a source.
const SELECT_STEP = `SELECT t.definition_version, t.parent_task_id, e.id AS event_id, e.type, e.payload
  FROM runtime.task t JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2 AND t.user_id = $3
    AND ((e.type = '${EVENT_TYPES.agentMessage}' AND e.trust = 'untrusted')
      OR (e.type = '${WAKE_FIRED_EVENT}' AND e.trust = 'system'))`;

/** A finished task whose answer may go back: its id and its owner. */
export interface Answering {
  taskId: string;
  agentId: string;
}

/** Where a task's answer goes back to: the message that started its chain and how it got there. */
export interface ReturnSource {
  /** The agent message the answer replies to. */
  source: AgentMessageEventPayload;
  /** The answering task's own source event: the agent message, or the wake that continued it. */
  sourceEventId: string;
  /** The answering task's pinned definition version; empty when unset. */
  definitionVersion: string;
  /** True when the answering task is a wake_when continuation of the task that was messaged. */
  continuation: boolean;
}

interface Step {
  definition_version: number | null;
  parent_task_id: string | null;
  event_id: string;
  type: string;
  payload: unknown;
}

type Query = (sql: string, params: unknown[]) => Promise<{ rows: Step[] }>;

/**
 * Whether `source` may be answered by `answer`: a direct, first message to the answering agent
 * (not a room, not a reply); a delegation only when the answer is a continuation (and the
 * delegator's thread is known), because a delegated task's own result goes back through the
 * coordinator workflow.
 */
function mayReturn(
  source: AgentMessageEventPayload,
  row: EventRow,
  answer: Answering,
  continuation: boolean,
): boolean {
  if (source.userId !== row.user_id || source.recipientAgentId !== answer.agentId) return false;
  if (source.roomId !== undefined || source.inReplyTo !== undefined) return false;
  if (source.kind === undefined || source.kind === 'message') return true;
  // A delegation's own thread is the delegate's: with no sender thread named there is nowhere safe to return to.
  return continuation && source.kind === 'delegation' && source.senderThreadId !== undefined;
}

/** Whether a step is a wake_when firing of this agent that continues its parent task. */
function isWakeOf(step: Step, agentId: string): boolean {
  if (step.type !== WAKE_FIRED_EVENT || step.parent_task_id === null) return false;
  const wake = wakeFiredSchema.safeParse(step.payload);
  return wake.success && wake.data.agentId === agentId && wake.data.taskId === step.parent_task_id;
}

/** The agent message of a step, parsed; undefined for another event type or a bad payload. */
function messageOf(step: Step): AgentMessageEventPayload | undefined {
  if (step.type !== EVENT_TYPES.agentMessage) return undefined;
  const parsed = agentMessageEventPayloadSchema.safeParse(step.payload);
  return parsed.success ? parsed.data : undefined;
}

/** Walk wake continuations from the answering task up to the task an agent message started. */
async function walk(
  query: Query,
  row: EventRow,
  answer: Answering,
): Promise<ReturnSource | undefined> {
  const first = (await query(SELECT_STEP, [answer.taskId, answer.agentId, row.user_id])).rows[0];
  if (first === undefined) return undefined;
  const version = first.definition_version === null ? '' : String(first.definition_version);
  let step: Step = first;
  for (let wakes = 0; wakes <= MAX_WAKE_CHAIN; wakes += 1) {
    const source = messageOf(step);
    const continuation = wakes > 0;
    if (source !== undefined) {
      if (!mayReturn(source, row, answer, continuation)) return undefined;
      // The answering task's own source event keeps the request id unique per continuation.
      return { source, sourceEventId: first.event_id, definitionVersion: version, continuation };
    }
    if (!isWakeOf(step, answer.agentId) || step.parent_task_id === null) return undefined;
    const parent = (await query(SELECT_STEP, [step.parent_task_id, answer.agentId, row.user_id]))
      .rows[0];
    if (parent === undefined) return undefined;
    step = parent;
  }
  return undefined;
}

/**
 * The agent message the answering task's answer goes back for: the one that woke the task, or,
 * for a task woken by its own wake_when, the one that woke the task it continues (at most
 * MAX_WAKE_CHAIN wake tasks up). Read under the event owner's tenant context; every task on the
 * way must be that user's and that agent's own, so a walk never crosses to another agent or tenant.
 * @param deps - pool.
 * @param row - the answering event (its user is the tenant).
 * @param answer - the answering task and its owner.
 * @returns undefined when the answer owes no return.
 */
export async function returnSourceOf(
  deps: Pick<RoutingDeps, 'pool'>,
  row: EventRow,
  answer: Answering,
): Promise<ReturnSource | undefined> {
  return withUserContext(deps.pool, row.user_id, (c) =>
    walk((sql, params) => c.query<Step>(sql, params), row, answer),
  );
}
