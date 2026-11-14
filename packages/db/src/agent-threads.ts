import type { AgentThread } from '@magnet/api-contract';
import { AGENT_REPLY_VIA_ROUTINE_DELIVERY } from '@magnet/runtime-contracts';
import type pg from 'pg';

interface ThreadRow {
  thread_id: string;
  last_event_id: string;
  last_activity_at: Date;
}

/**
 * A 1:1 thread is one the caller opened with `targetAgentId` set on a message.received event
 * (room messages carry no target agent), or one a routine of the agent delivered its result to
 * (an agent.reply with via `routine_delivery`). A thread that is a room is excluded as well.
 */
const LIST_SQL = `SELECT t.thread_id, max(t.id) AS last_event_id,
    max(t.occurred_at) AS last_activity_at
  FROM (
    SELECT e.id, e.occurred_at, e.payload->>'threadId' AS thread_id
    FROM event_log.event e
    WHERE e.user_id = $1 AND e.payload->>'threadId' IS NOT NULL
      AND ((e.type = 'message.received' AND e.payload->>'targetAgentId' = $2)
        OR (e.type = 'agent.reply' AND e.payload->>'via' = $4 AND e.payload->>'agentId' = $2))
  ) t
  WHERE NOT EXISTS (SELECT 1 FROM runtime.room r WHERE r.id = t.thread_id)
  GROUP BY 1 ORDER BY max(t.id) DESC LIMIT $3`;

/**
 * List a user's 1:1 threads with an agent, most recent activity first.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 * @param limit - maximum number of threads.
 */
export async function listAgentThreads(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  limit: number,
): Promise<AgentThread[]> {
  const params = [userId, agentId, limit, AGENT_REPLY_VIA_ROUTINE_DELIVERY];
  const res = await c.query<ThreadRow>(LIST_SQL, params);
  return res.rows.map((r) => ({
    thread_id: r.thread_id,
    last_event_id: r.last_event_id,
    last_activity_at: r.last_activity_at.toISOString(),
  }));
}

/**
 * The user's most recently active 1:1 thread with an agent, or null when there is none.
 * @param c - client already inside the user's context transaction.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 */
export async function latestAgentThread(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<string | null> {
  const [latest] = await listAgentThreads(c, userId, agentId, 1);
  return latest?.thread_id ?? null;
}
