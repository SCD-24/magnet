import type {
  AgentMessageDroppedPayload,
  AgentMessageLimits,
  SendAgentMessageInput,
  SendAgentMessageResult,
} from '@magnet/runtime-contracts';
import type pg from 'pg';

const COUNT_TASK_MESSAGES =
  'SELECT count(*)::int AS n FROM runtime.agent_message WHERE sender_task_id = $1';

const COUNT_USER_MESSAGES = `SELECT count(*)::int AS n FROM runtime.agent_message
  WHERE user_id = $1 AND created_at > now() - interval '1 hour'`;

/** A cap a send ran into, with the limit that was configured. */
export interface Cap {
  reason: AgentMessageDroppedPayload['reason'];
  limit: number;
}

/** The sender-task lineage a send's hop is derived from. */
export interface HopScope {
  hop: number;
  correlationId: string | null;
}

/** Hop of the message a send from this task would create. */
export function nextHop(scope: HopScope): number {
  return scope.correlationId === null ? 0 : scope.hop + 1;
}

/** The rejected result a model sees for a capped send. */
export function capRefusal(cap: Cap): SendAgentMessageResult {
  return {
    status: 'rejected',
    error: `${cap.reason}: agent message limit of ${String(cap.limit)} reached`,
  };
}

/** The agent.message.dropped payload for a send refused at a cap (ids and counts only). */
export function droppedPayload(
  w: { input: SendAgentMessageInput; recipientId: string; threadId?: string | undefined },
  scope: HopScope,
  cap: Cap,
): AgentMessageDroppedPayload {
  const { userId, senderAgentId, taskId } = w.input;
  return {
    ...{ reason: cap.reason, stage: 'send', userId, senderAgentId },
    ...{ recipientAgentId: w.recipientId, senderTaskId: taskId },
    ...(scope.correlationId === null ? {} : { correlationId: scope.correlationId }),
    ...{ hop: nextHop(scope), limit: cap.limit },
  };
}

async function countOf(client: pg.PoolClient, sql: string, id: string): Promise<number> {
  const res = await client.query<{ n: number }>(sql, [id]);
  return res.rows[0]?.n ?? 0;
}

/**
 * The fan-out or hourly rate cap this send would exceed; undefined when it fits. A send of
 * `count` messages (a room message counts once per recipient) fits only if all of them do.
 */
export async function exceededCap(
  client: pg.PoolClient,
  input: SendAgentMessageInput,
  limits: AgentMessageLimits,
  count = 1,
): Promise<Cap | undefined> {
  const sent = await countOf(client, COUNT_TASK_MESSAGES, input.taskId);
  if (sent + count > limits.maxFanOutPerTask) {
    return { reason: 'fanout_limit', limit: limits.maxFanOutPerTask };
  }
  const lastHour = await countOf(client, COUNT_USER_MESSAGES, input.userId);
  if (lastHour + count > limits.maxPerUserPerHour) {
    return { reason: 'rate_limit', limit: limits.maxPerUserPerHour };
  }
  return undefined;
}
