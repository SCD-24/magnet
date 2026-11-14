/**
 * The delivered copy of a routine run's result: an agent turn and an agent.reply in the thread the
 * routine delivers to (the user's chat or a room). Like a room post, its turn has no task_id
 * (task_id and role identify the run's own reply) and `via` keeps the event from being read as the
 * task's answer or waking other agents.
 */
import {
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  EVENT_TYPES,
  originField,
} from '@magnet/runtime-contracts';
import type { AgentReplyPayload, RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { NO_UPDATE_MARKER } from './routine-delivery-block.js';
import { EVENT_SOURCE, EVENT_TRUST } from './step-events.js';
import type { Provenance } from './taint.js';

const INSERT_TURN_SQL = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, taint, origin)
  VALUES ($1, $2, $3, $4, 'agent', $5, $6::text[], $7::jsonb)`;
const INSERT_EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8)`;

/** The run reply to copy: its text and the id of its turn and agent.reply event. */
export interface RunReply {
  text: string;
  replyId: string;
}

/** Whether a reply's last non-blank line is exactly the NO_UPDATE marker: nothing is delivered. */
export function isNoUpdateReply(text: string): boolean {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  return lines.at(-1)?.trim() === NO_UPDATE_MARKER;
}

/**
 * Write the delivered copy of a routine run's reply in the caller's transaction, under `id`. Writes
 * nothing for a step that is not a routine run with delivery, or for a NO_UPDATE reply.
 */
export async function writeDeliveredCopy(
  client: pg.PoolClient,
  input: RunAgentStepInput,
  reply: RunReply,
  id: string,
  { taint, origin }: Provenance,
): Promise<void> {
  const delivery = input.context.routineDelivery;
  if (delivery === undefined || isNoUpdateReply(reply.text)) return;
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
  const turn = [id, userId, delivery.threadId, agentId, text, taint, JSON.stringify(origin)];
  await client.query(INSERT_TURN_SQL, turn);
  const row = [id, agentId, taskId, EVENT_TYPES.agentReply, JSON.stringify(payload), userId];
  await client.query(INSERT_EVENT_SQL, [...row, EVENT_SOURCE, EVENT_TRUST]);
}
