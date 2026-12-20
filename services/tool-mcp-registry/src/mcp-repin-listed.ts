import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { pinnedTools, riskClassesOf } from './listed-admin.js';
import type { ListedConnector } from './listed-connectors.js';
import { assertTools } from './mcp-admin.js';
import { schemaHash, toolIdsOf } from './mcp-introspector.js';
import { applyTools, diffTools } from './mcp-refresh.js';
import {
  latestVersions,
  liveVersions,
  loadOwnServer,
  mcpToolOf,
  ownersOf,
  parsePinned,
  saveRefreshed,
  setVersionStatus,
} from './mcp-store.js';
import type { ServerRow } from './mcp-store.js';

const PAUSED = 'paused';
const REVOKED = 'revoked';
const ACTIVE = 'active';

export interface StaleServer {
  id: string;
  owner_id: string;
  listed_id: string;
}

export interface RepinLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

function revisionOf(connector: ListedConnector): string {
  return schemaHash(pinnedTools(connector));
}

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

async function pauseChanged(
  c: pg.PoolClient,
  serverId: string,
  names: readonly string[],
): Promise<void> {
  const changed = new Set(names);
  for (const row of await liveVersions(c, serverId)) {
    if (changed.has(mcpToolOf(row.schema) ?? '')) await setVersionStatus(c, row, PAUSED);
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

async function applyCatalogue(
  c: pg.PoolClient,
  row: ServerRow,
  owner: string,
  connector: ListedConnector,
): Promise<void> {
  const pinned = parsePinned(row.pinned_tools);
  const tools = pinnedTools(connector);
  assertTools(row.id, tools);
  const latest = await latestVersions(c, row.id);
  const gone = new Set(latest.filter((v) => v.status === REVOKED).map((v) => v.tool_id));
  const idOf = toolIdsOf(row.id, tools, ownersOf(latest));
  const changes = diffTools(pinned.tools, tools, (name) => gone.has(idOf(name)));
  if (changes.length === 0) return;
  const target = { id: row.id, userId: owner, prefix: row.prefix ?? '' };
  await applyTools(c, target, tools, riskClassesOf(connector));
  const changed = changes.filter((ch) => ch.kind !== 'removed').map((ch) => ch.name);
  await pauseChanged(c, row.id, changed);
  const { credentialHandle } = pinned;
  const pending = { schemaHash: revisionOf(connector), tools };
  await saveRefreshed(c, row.id, { credentialHandle, tools: pinned.tools, pending });
}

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
