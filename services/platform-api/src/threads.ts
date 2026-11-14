import { AGENT_THREADS_DEFAULT_LIMIT, AGENT_THREADS_MAX_LIMIT } from '@magnet/api-contract';
import type { AgentThread } from '@magnet/api-contract';
import { listAgentThreads as listThreadsInContext, withUserContext } from '@magnet/db';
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

/**
 * List the caller's 1:1 threads with an agent (including routine-delivery threads), most recent activity
 * first, under the user's RLS context.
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
  return withUserContext(pool, userId, (c) => listThreadsInContext(c, userId, agentId, limit));
}
