import { AGENT_THREADS_DEFAULT_LIMIT, AGENT_THREADS_MAX_LIMIT } from '@magnet/api-contract';
import type { AgentThread } from '@magnet/api-contract';
import { listAgentThreads as listThreadsInContext, withUserContext } from '@magnet/db';
import type pg from 'pg';

export const AGENT_THREADS_PATH = /^\/v1\/agents\/([^/]+)\/threads$/;

export function parseThreadsLimit(raw: string | null): number | undefined {
  if (raw === null) return AGENT_THREADS_DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), AGENT_THREADS_MAX_LIMIT);
}

export function parseIncludeArchived(raw: string | null): boolean | undefined {
  if (raw === null || raw === '0' || raw === 'false') return false;
  return raw === '1' || raw === 'true' ? true : undefined;
}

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
