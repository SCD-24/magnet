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
 * Parse the `include_archived` query value: absent, `0` or `false` leave archived threads out,
 * `1` or `true` list them.
 * @param raw - the raw query value, or null when absent.
 * @returns the flag, or undefined when the value is none of these.
 */
export function parseIncludeArchived(raw: string | null): boolean | undefined {
  if (raw === null || raw === '0' || raw === 'false') return false;
  return raw === '1' || raw === 'true' ? true : undefined;
}

/**
 * List the caller's 1:1 threads with an agent (including routine-delivery threads), most recent activity
 * first, with title, preview and archive flag, under the user's RLS context. Archived threads are
 * left out unless `includeArchived`.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param agentId - agent ULID.
 * @param page - maximum number of threads and whether archived threads are listed.
 */
export async function listAgentThreads(
  pool: pg.Pool,
  userId: string,
  agentId: string,
  page: { limit: number; includeArchived: boolean },
): Promise<AgentThread[]> {
  const { limit, includeArchived } = page;
  return withUserContext(pool, userId, (c) =>
    listThreadsInContext(c, userId, agentId, limit, includeArchived),
  );
}
