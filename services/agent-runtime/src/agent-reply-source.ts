import { withUserContext } from '@magnet/db';
import {
  EVENT_TYPES,
  WAKE_FIRED_EVENT,
  agentMessageEventPayloadSchema,
  wakeFiredSchema,
} from '@magnet/runtime-contracts';
import type { AgentMessageEventPayload } from '@magnet/runtime-contracts';
import type { EventRow, RoutingDeps } from './routing.js';

export const MAX_WAKE_CHAIN = 5;

const SELECT_STEP = `SELECT t.definition_version, t.parent_task_id, e.id AS event_id, e.type, e.payload
  FROM runtime.task t JOIN event_log.event e ON e.id = t.source_event_id
  WHERE t.id = $1 AND t.owner_agent_id = $2 AND t.user_id = $3
    AND ((e.type = '${EVENT_TYPES.agentMessage}' AND e.trust = 'untrusted')
      OR (e.type = '${WAKE_FIRED_EVENT}' AND e.trust = 'system'))`;

export interface Answering {
  taskId: string;
  agentId: string;
}

export interface ReturnSource {
  source: AgentMessageEventPayload;
  sourceEventId: string;
  definitionVersion: string;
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

function mayReturn(
  source: AgentMessageEventPayload,
  row: EventRow,
  answer: Answering,
  continuation: boolean,
): boolean {
  if (source.userId !== row.user_id || source.recipientAgentId !== answer.agentId) return false;
  if (source.roomId !== undefined || source.inReplyTo !== undefined) return false;
  if (source.kind === undefined || source.kind === 'message') return true;
  return continuation && source.kind === 'delegation' && source.senderThreadId !== undefined;
}

function isWakeOf(step: Step, agentId: string): boolean {
  if (step.type !== WAKE_FIRED_EVENT || step.parent_task_id === null) return false;
  const wake = wakeFiredSchema.safeParse(step.payload);
  return wake.success && wake.data.agentId === agentId && wake.data.taskId === step.parent_task_id;
}

function messageOf(step: Step): AgentMessageEventPayload | undefined {
  if (step.type !== EVENT_TYPES.agentMessage) return undefined;
  const parsed = agentMessageEventPayloadSchema.safeParse(step.payload);
  return parsed.success ? parsed.data : undefined;
}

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

export async function returnSourceOf(
  deps: Pick<RoutingDeps, 'pool'>,
  row: EventRow,
  answer: Answering,
): Promise<ReturnSource | undefined> {
  return withUserContext(deps.pool, row.user_id, (c) =>
    walk((sql, params) => c.query<Step>(sql, params), row, answer),
  );
}
