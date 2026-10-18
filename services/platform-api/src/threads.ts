import { AGENT_THREADS_DEFAULT_LIMIT, AGENT_THREADS_MAX_LIMIT } from '@magnet/api-contract';
import type { AgentThread } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** Path of the per-agent thread list; capture 1 is the agent id. */
export const AGENT_THREADS_PATH = /^\/v1\/agents\/([^/]+)\/threads$/;

/**
 * Parse the `limit` query value: default {@link AGENT_THREADS_DEFAULT_LIMIT}, clamped to
 * {@link AGENT_THREADS_MAX_LIMIT}.
 * @param raw - the raw query value, or null when absent.
 * @returns the limit, or undefined when it is not a positive integer.
 */
export function parseThreadsLimit(raw: string | null): number | undefined {
  if (raw === null) return AGENT_THREADS_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), AGENT_THREADS_MAX_LIMIT);
}

interface ThreadRow {
  thread_id: string;
  last_event_id: string;
  last_activity_at: Date;
}

/**
 * A 1:1 thread is one the caller opened with `targetAgentId` set on a message.received event
 * (room messages carry no target agent). A thread that is a room is excluded as well.
 */
const LIST_SQL = `SELECT e.payload->>'threadId' AS thread_id, max(e.id) AS last_event_id,
    max(e.occurred_at) AS last_activity_at
  FROM event_log.event e
  WHERE e.user_id = $1 AND e.type = 'message.received'
    AND e.payload->>'targetAgentId' = $2 AND e.payload->>'threadId' IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM runtime.room r WHERE r.id = e.payload->>'threadId')
  GROUP BY 1 ORDER BY max(e.id) DESC LIMIT $3`;

/**
 * List the caller's 1:1 threads with an agent, most recent activity first, under the user's RLS
 * context.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 * @param limit - maximum number of threads.
 */
export async function listAgentThreads(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  limit: number,
): Promise<AgentThread[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<ThreadRow>(LIST_SQL, [userId, agentId, limit]),
  );
  return res.rows.map((r) => ({
    thread_id: r.thread_id,
    last_event_id: r.last_event_id,
    last_activity_at: r.last_activity_at.toISOString(),
  }));
}
