import {
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  EVENT_TYPES,
  originField,
} from '@magnet/runtime-contracts';
import type { AgentReplyPayload, RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import { NO_UPDATE_MARKER } from './routine-delivery-block.js';
import { EVENT_SOURCE, EVENT_TRUST } from './step-events.js';
import type { Provenance } from './taint.js';

const INSERT_TURN_SQL = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, taint, origin, taint_complete)
  VALUES ($1, $2, $3, $4, 'agent', $5, $6::text[], $7::jsonb, $8)`;
const INSERT_EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

export interface RunReply {
  text: string;
  replyId: string;
}

export function isNoDeliveryReply(text: string): boolean {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const last = lines.at(-1)?.trim();
  return last === NO_UPDATE_MARKER || text.trim() === NO_REPLY_SENTINEL;
}

export async function writeDeliveredCopy(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  reply: RunReply,
  id: string,
  { taint, origin, taintComplete }: Provenance,
): Promise<void> {
  const delivery = input.context.routineDelivery;
  if (delivery === undefined || isNoDeliveryReply(reply.text)) return;
  const { userId, agentId, taskId } = input;
  const text = `Routine: ${delivery.routineName}\n\n${reply.text}`;
  const routine = { id: delivery.routineId, name: delivery.routineName };
  const payload: AgentReplyPayload = {
    ...{ taskId, threadId: delivery.threadId, agentId, text },
    ...(taint.length === 0 ? {} : { taint }),
    ...originField(origin),
    via: AGENT_REPLY_VIA_ROUTINE_DELIVERY,
    routine: { ...routine, runThreadId: input.threadId, replyEventId: reply.replyId },
  };
  const copy = [id, userId, delivery.threadId, agentId, text, taint, JSON.stringify(origin)];
  await client.query(INSERT_TURN_SQL, [...copy, taintComplete]);
  const row = [id, agentId, taskId, EVENT_TYPES.agentReply, JSON.stringify(payload), userId];
  await client.query(INSERT_EVENT_SQL, [...row, EVENT_SOURCE, EVENT_TRUST]);
}
