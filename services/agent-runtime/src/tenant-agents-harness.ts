import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import type { AgentsClient } from './routing.js';

/*
 * Test isolation for subscriber DB tests (issue #192).
 *
 * The DB test files share one event log and run in parallel. A subscriber with a fresh
 * cursor drains every tenant's events, other test files' included, and its mocked registry
 * and recorders then act on them: stray tasks, duplicate room.* events, wrong counts.
 * Cursors cannot isolate this (ULIDs of concurrent files interleave and drains look back
 * CURSOR_LOOKBACK_MS), so each test scopes its subscriber to its own tenant instead:
 * the pool only reads this tenant's events, and the registry only knows this tenant.
 */

const EVENT_SELECT_HEAD = 'SELECT id, user_id, payload FROM event_log.event\n  WHERE (';

/**
 * A registry mock's getAgent answer: a routed task is pinned to the agent's active definition
 * version (#678), so an answer without one makes createTask throw MissingActiveVersionError.
 * @param r - the lookup request.
 * @returns an agent that has active version 1.
 */
export const activeAgent = (r: {
  agentId: string;
}): Promise<{ id: string; definitionVersion: string }> =>
  Promise.resolve({ id: r.agentId, definitionVersion: '1' });

/**
 * Scope a mocked registry to one test tenant.
 * @param userId - the only tenant the registry knows.
 * @param inner - the lookups to apply for that tenant.
 * @returns an AgentsClient that rejects other tenants with NotFound (the subscriber skips them).
 */
export function scopeAgentsToTenant(userId: string, inner: AgentsClient): AgentsClient {
  const guard = async <T>(req: { userId: string }, call: () => Promise<T>): Promise<T> => {
    if (req.userId !== userId) {
      throw new ConnectError('unknown tenant', Code.NotFound);
    }
    return call();
  };
  return {
    getAgent: (req) => guard(req, () => inner.getAgent(req)),
    resolveHandle: (req) => guard(req, () => inner.resolveHandle(req)),
    getDefaultAgent: (req) => guard(req, () => inner.getDefaultAgent(req)),
  };
}

/**
 * Scope a pool's subscriber event reads (selectEventsSql) to a set of tenants; everything else
 * passes through untouched. Filtering in SQL, before the batch LIMIT, keeps batches full.
 * @param pool - the runtime_service pool.
 * @param userIds - the only tenants whose events the subscriber may read.
 * @returns a pool that never returns another tenant's events to a subscriber drain.
 */
export function scopePoolToTenants(pool: pg.Pool, userIds: readonly string[]): pg.Pool {
  const query = (text: unknown, params: unknown): unknown => {
    if (
      typeof text === 'string' &&
      text.includes('ORDER BY id LIMIT') &&
      !text.startsWith(EVENT_SELECT_HEAD)
    ) {
      throw new Error('selectEventsSql changed shape: update scopePoolToTenant');
    }
    if (typeof text !== 'string' || !text.startsWith(EVENT_SELECT_HEAD)) {
      return (pool.query as (t: unknown, p: unknown) => unknown)(text, params);
    }
    const scoped = text.replace(
      EVENT_SELECT_HEAD,
      EVENT_SELECT_HEAD.slice(0, -1) + 'user_id = ANY($2::text[]) AND (',
    );
    return pool.query(scoped, [...(params as unknown[]), [...userIds]]);
  };
  return new Proxy(pool, {
    get(target, prop) {
      if (prop === 'query') return query;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

/**
 * Scope a pool's subscriber event reads (selectEventsSql) to one tenant.
 * @param pool - the runtime_service pool.
 * @param userId - the only tenant whose events the subscriber may read.
 * @returns a pool that never returns another tenant's events to a subscriber drain.
 */
export function scopePoolToTenant(pool: pg.Pool, userId: string): pg.Pool {
  return scopePoolToTenants(pool, [userId]);
}
