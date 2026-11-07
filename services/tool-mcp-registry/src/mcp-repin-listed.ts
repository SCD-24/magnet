import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { pinnedTools, riskClassesOf } from './listed-admin.js';
import type { ListedConnector } from './listed-connectors.js';
import { assertTools } from './mcp-admin.js';
import { mcpToolId, schemaHash } from './mcp-introspector.js';
import { applyTools, diffTools } from './mcp-refresh.js';
import {
  latestVersions,
  liveVersions,
  loadOwnServer,
  parsePinned,
  saveRefreshed,
  setVersionStatus,
} from './mcp-store.js';
import type { ServerRow } from './mcp-store.js';

const PAUSED = 'paused';
const REVOKED = 'revoked';
const ACTIVE = 'active';

/** A listed server whose pinned revision differs from the catalogue's. */
export interface StaleServer {
  id: string;
  owner_id: string;
  listed_id: string;
}

/** Logger surface used by the re-pin pass. */
export interface RepinLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

/** The revision a server pinned from the connector carries (the hash of its pinned tools). */
function revisionOf(connector: ListedConnector): string {
  return schemaHash(pinnedTools(connector));
}

/**
 * Active listed servers, across tenants, whose listed_revision differs from the catalogue's
 * current one. Goes through the SECURITY DEFINER function; the table itself is tenant-isolated.
 */
export async function listStaleListed(
  pool: pg.Pool,
  connectors: readonly ListedConnector[],
  limit: number,
): Promise<StaleServer[]> {
  const res = await pool.query<StaleServer>(
    'SELECT id, owner_id, listed_id FROM tools.list_listed_servers_stale($1::text[], $2::text[], $3)',
    [connectors.map((c) => c.id), connectors.map(revisionOf), limit],
  );
  return res.rows;
}

function isStale(row: ServerRow | undefined, connector: ListedConnector): row is ServerRow {
  return row !== undefined && row.status === ACTIVE && row.listed_id === connector.id;
}

/** Pause every live version of the changed tools; they stay paused until reviewed. */
async function pauseChanged(
  c: pg.PoolClient,
  serverId: string,
  names: readonly string[],
): Promise<void> {
  const ids = new Set(names.map((name) => mcpToolId(serverId, name)));
  for (const row of await liveVersions(c, serverId)) {
    if (ids.has(row.tool_id)) await setVersionStatus(c, row, PAUSED);
  }
}

async function recordRevision(c: pg.PoolClient, id: string, revision: string): Promise<void> {
  await c.query('UPDATE tools.mcp_server SET listed_revision = $2 WHERE id = $1', [id, revision]);
}

async function currentRevision(c: pg.PoolClient, id: string): Promise<string | null> {
  const res = await c.query<{ listed_revision: string | null }>(
    'SELECT listed_revision FROM tools.mcp_server WHERE id = $1',
    [id],
  );
  return res.rows[0]?.listed_revision ?? null;
}

async function revokedTools(c: pg.PoolClient, serverId: string): Promise<Set<string>> {
  const latest = await latestVersions(c, serverId);
  return new Set(latest.filter((v) => v.status === REVOKED).map((v) => v.tool_id));
}

/** Version the catalogue's tools, pause the changed ones, keep the catalogue as the pending change. */
async function applyCatalogue(
  c: pg.PoolClient,
  row: ServerRow,
  owner: string,
  connector: ListedConnector,
): Promise<void> {
  const pinned = parsePinned(row.pinned_tools);
  const tools = pinnedTools(connector);
  assertTools(row.id, tools);
  const gone = await revokedTools(c, row.id);
  const changes = diffTools(pinned.tools, tools, (name) => gone.has(mcpToolId(row.id, name)));
  if (changes.length === 0) return;
  const target = { id: row.id, userId: owner, prefix: row.prefix ?? '' };
  await applyTools(c, target, tools, riskClassesOf(connector));
  const changed = changes.filter((ch) => ch.kind !== 'removed').map((ch) => ch.name);
  await pauseChanged(c, row.id, changed);
  const { credentialHandle } = pinned;
  const pending = { schemaHash: revisionOf(connector), tools };
  await saveRefreshed(c, row.id, { credentialHandle, tools: pinned.tools, pending });
}

/**
 * Re-pin one stale server from the catalogue under a row lock. Tools that differ from the approved
 * pin are versioned and paused (never approved), removed ones are revoked, and the catalogue's tools
 * are kept as the pending change; the new revision is recorded either way.
 * @returns false when the server is no longer stale.
 */
async function repinLocked(
  c: pg.PoolClient,
  server: StaleServer,
  connector: ListedConnector,
): Promise<boolean> {
  const row = await loadOwnServer(c, server.owner_id, server.id, true);
  const revision = revisionOf(connector);
  if (!isStale(row, connector) || (await currentRevision(c, row.id)) === revision) return false;
  await applyCatalogue(c, row, server.owner_id, connector);
  await recordRevision(c, row.id, revision);
  return true;
}

async function repinOne(
  pool: pg.Pool,
  server: StaleServer,
  connector: ListedConnector,
): Promise<boolean> {
  return withUserContext(pool, server.owner_id, (c) => repinLocked(c, server, connector));
}

/**
 * Re-pin up to `limit` stale listed servers. One failing server is logged and skipped; the rest
 * still run.
 * @returns the number of servers re-pinned.
 */
export async function repinStaleListed(
  pool: pg.Pool,
  connectors: readonly ListedConnector[],
  logger: RepinLogger,
  limit: number,
): Promise<number> {
  const byId = new Map(connectors.map((c) => [c.id, c]));
  let done = 0;
  for (const server of await listStaleListed(pool, connectors, limit)) {
    try {
      const connector = byId.get(server.listed_id) as ListedConnector;
      if (await repinOne(pool, server, connector)) done += 1;
    } catch (err) {
      logger.warn({ serverId: server.id, err }, 'listed server re-pin failed');
    }
  }
  logger.info({ count: done }, 'listed re-pin pass done');
  return done;
}
