import { Code, ConnectError } from '@connectrpc/connect';
import { isReservedHandle } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

const HANDLE_PATTERN = /^@[a-z0-9](?:[a-z0-9-]{1,37}[a-z0-9])$/;
/** Days an old handle keeps redirecting to the renamed agent. */
export const REDIRECT_DAYS = 30;

/** A resolved handle. */
export interface ResolvedHandleRow {
  agentId: string;
  canonicalHandle: string;
  redirected: boolean;
}

interface HandleRow {
  agent_id: string;
  owner_id: string;
  state: string;
  live: boolean;
}

/**
 * Lowercase and validate a handle.
 * @param raw - user supplied handle.
 * @returns the normalized handle.
 * @throws ConnectError InvalidArgument when the format is invalid.
 */
export function normalizeHandle(raw: string): string {
  const handle = raw.toLowerCase();
  if (!HANDLE_PATTERN.test(handle)) {
    throw new ConnectError('invalid handle format', Code.InvalidArgument);
  }
  return handle;
}

/**
 * Claim a handle for an agent inside the caller's user-scoped transaction.
 * Race-safe: the unique key makes concurrent claimers resolve to one winner.
 * Own reservations and expired reservations are reusable.
 * @param client - RLS-scoped client for the owner.
 * @param handle - normalized handle.
 * @param agentId - agent that will own the handle.
 * @param ownerId - owning user.
 * @throws ConnectError AlreadyExists when the handle is taken or reserved, or is a broadcast
 *   handle (`@here`, `@everyone`, `@all`) no agent may take.
 */
export async function claimHandle(
  client: pg.PoolClient,
  handle: string,
  agentId: string,
  ownerId: string,
): Promise<void> {
  if (isReservedHandle(handle)) throw new ConnectError('handle is reserved', Code.AlreadyExists);
  await client.query(
    `DELETE FROM registry.handle
     WHERE handle = $1 AND state = 'reserved' AND (expires_at <= now() OR owner_id = $2)`,
    [handle, ownerId],
  );
  const res = await client.query(
    `INSERT INTO registry.handle (handle, agent_id, owner_id, state)
     VALUES ($1, $2, $3, 'active') ON CONFLICT (handle) DO NOTHING RETURNING handle`,
    [handle, agentId, ownerId],
  );
  if (res.rowCount === 0) {
    throw new ConnectError('handle is already taken', Code.AlreadyExists);
  }
}

/**
 * Move an agent to a new handle; the old handle is reserved as a redirect for 30 days.
 * @param client - RLS-scoped client for the owner.
 * @param agent - the agent being renamed.
 * @param agent.id - agent id.
 * @param agent.owner_id - owning user.
 * @param agent.handle - current handle, if any.
 * @param rawNew - requested new handle.
 * @returns the normalized new handle.
 */
export async function renameHandle(
  client: pg.PoolClient,
  agent: { id: string; owner_id: string; handle: string | null },
  rawNew: string,
): Promise<string> {
  const next = normalizeHandle(rawNew);
  if (next === agent.handle) return next;
  await claimHandle(client, next, agent.id, agent.owner_id);
  if (agent.handle !== null) {
    await client.query(
      `UPDATE registry.handle SET state = 'reserved',
         expires_at = now() + make_interval(days => $2) WHERE handle = $1`,
      [agent.handle, REDIRECT_DAYS],
    );
  }
  await client.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [agent.id, next]);
  return next;
}

/** The agent's canonical handle, or null when the agent is archived (it no longer resolves). */
async function canonicalOf(pool: pg.Pool, row: HandleRow, handle: string): Promise<string | null> {
  const res = await withUserContext(pool, row.owner_id, (c) =>
    c.query<{ handle: string | null; status: string | null }>(
      'SELECT handle, status FROM registry.agent WHERE id = $1',
      [row.agent_id],
    ),
  );
  const agent = res.rows[0];
  if (agent?.status === 'archived') return null;
  return row.state === 'active' ? handle : (agent?.handle ?? handle);
}

/**
 * Resolve a handle (public read) following a live redirect to the canonical handle.
 * @param pool - pg pool.
 * @param raw - handle to resolve.
 * @returns the agent it points at.
 * @throws ConnectError NotFound when unknown, the redirect has expired or the agent is archived
 *   (an archived agent keeps its handle claimed but is no longer addressable).
 */
export async function resolveHandle(pool: pg.Pool, raw: string): Promise<ResolvedHandleRow> {
  const handle = normalizeHandle(raw);
  const res = await pool.query<HandleRow>(
    `SELECT agent_id, owner_id, state, (state = 'active' OR expires_at > now()) AS live
     FROM registry.handle WHERE handle = $1`,
    [handle],
  );
  const row = res.rows[0];
  if (row === undefined || !row.live) {
    throw new ConnectError('handle not found', Code.NotFound);
  }
  const canonicalHandle = await canonicalOf(pool, row, handle);
  if (canonicalHandle === null) throw new ConnectError('handle not found', Code.NotFound);
  return { agentId: row.agent_id, canonicalHandle, redirected: row.state === 'reserved' };
}
