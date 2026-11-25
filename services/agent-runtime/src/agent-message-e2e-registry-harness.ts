/*
 * Registry `Agents` stub of the agent-to-agent messaging E2E, backed by the real registry rows.
 * Re-exported from agent-message-e2e-harness.ts. Never imported by production code (excluded from
 * the build).
 */
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import type { AgentsClient } from './routing.js';

const notFound = (what: string): ConnectError =>
  new ConnectError(`${what} not found`, Code.NotFound);

/**
 * Same predicates as the registry's `BY_HANDLE_OR_OWN_REDIRECT` plus its archived filter
 * (services/agent-registry/src/agents.ts): the caller's agent with that current handle, or the
 * agent behind the caller's own unexpired `reserved` handle row.
 */
const RESOLVE_HANDLE_SQL = `SELECT a.id FROM registry.agent a
  WHERE a.owner_id = $2 AND (a.handle = $1 OR a.id = (
    SELECT h.agent_id FROM registry.handle h
    WHERE h.handle = $1 AND h.state = 'reserved' AND h.expires_at > now() AND h.owner_id = $2))
  AND a.status IS DISTINCT FROM 'archived'`;

/**
 * `Agents` client backed by the real registry.agent / registry.handle / registry."user" rows
 * (read through `admin`, under the requested user's RLS context, so a handle or id of another
 * tenant is NotFound exactly like the real registry).
 * @param admin - pool connected as the migrator/admin role.
 * @param scopeUserIds - when given, users outside the set always get NotFound. Use the fixture
 *   users so subscribers on a shared database never route other tests' leftover events.
 */
export function createRegistryAgents(
  admin: pg.Pool,
  scopeUserIds?: readonly string[],
): AgentsClient {
  type Row = { id: string | null; definitionVersion?: string | null; handle?: string | null };
  const one = async (userId: string, sql: string, params: string[], what: string) => {
    if (scopeUserIds !== undefined && !scopeUserIds.includes(userId)) throw notFound(what);
    const rows = await withUserContext(admin, userId, async (c) => {
      const res = await c.query<Row>(sql, params);
      return res.rows;
    });
    const id = rows[0]?.id;
    if (id === undefined || id === null) throw notFound(what);
    const version = rows[0]?.definitionVersion;
    const handle = rows[0]?.handle;
    return { id, definitionVersion: version ?? undefined, handle: handle ?? undefined };
  };
  return {
    getAgent: (r) =>
      one(
        r.userId,
        'SELECT id, handle, active_definition_version::text AS "definitionVersion" FROM registry.agent WHERE id = $1 AND owner_id = $2',
        [r.agentId, r.userId],
        'agent',
      ),
    resolveHandle: (r) => one(r.userId, RESOLVE_HANDLE_SQL, [r.handle, r.userId], 'handle'),
    getDefaultAgent: (r) =>
      one(
        r.userId,
        'SELECT default_agent_id AS id FROM registry."user" WHERE id = $1',
        [r.userId],
        'default agent',
      ),
  };
}
