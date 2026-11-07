import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createConnectionsAdmin } from './connections-admin.js';
import { pinnedTools, createListedAdmin } from './listed-admin.js';
import { loadListedConnectors } from './listed-connectors.js';
import type { ListedConnector } from './listed-connectors.js';
import { mcpToolId, schemaHash } from './mcp-introspector.js';
import { listStaleListed, repinStaleListed } from './mcp-repin-listed.js';
import { ctx, logger } from './test-support.js';

const warnings: unknown[] = [];
const log = { ...logger, warn: (...a: unknown[]) => warnings.push(a) };
const BATCH = 1000;
const CHANGED_TOOL = 'get_me';

describe.skipIf(!process.env.DATABASE_URL)('re-pin listed servers against Postgres', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const conns = createConnectionsAdmin(pool, logger);
  let current: ListedConnector;
  let previous: ListedConnector;

  beforeAll(async () => {
    const { connectors } = await loadListedConnectors();
    current = connectors.find((c) => c.id === 'github') as ListedConnector;
    const tools = current.tools.map((t) =>
      t.name === CHANGED_TOOL ? { ...t, description: 'Returns the signed-in GitHub profile.' } : t,
    );
    previous = { ...current, tools };
  });

  afterAll(async () => {
    await pool.end();
  });

  /** A user with a github server pinned from `connector`. */
  async function pinned(connector: ListedConnector) {
    const userId = newUlid();
    const conn = await conns.createConnection(
      {
        userId,
        name: 'Work',
        authKind: 'oauth',
        host: 'github.com',
        provider: 'github',
        scopes: [],
        vaultRef: '',
      },
      ctx,
    );
    const admin = createListedAdmin(pool, logger, [connector]);
    const server = await admin.connectListed(
      { userId, listedId: connector.id, connectionId: conn.id ?? '' },
      ctx,
    );
    return { userId, serverId: server.id ?? '' };
  }

  async function revisionOf(userId: string, serverId: string) {
    const res = await withUserContext(pool, userId, (c) =>
      c.query<{ listed_revision: string; approval_status: string }>(
        'SELECT listed_revision, approval_status FROM tools.mcp_server WHERE id = $1',
        [serverId],
      ),
    );
    return res.rows[0];
  }

  async function statuses(userId: string, serverId: string, name: string) {
    const res = await withUserContext(pool, userId, (c) =>
      c.query<{ version: number; status: string }>(
        'SELECT version, status FROM tools.tool_version WHERE tool_id = $1 ORDER BY version',
        [mcpToolId(serverId, name)],
      ),
    );
    return res.rows.map((r) => [r.version, r.status]);
  }

  const currentRevision = () => schemaHash(pinnedTools(current));

  it('reaches another tenant row only through the definer function', async () => {
    const s = await pinned(previous);
    const direct = await pool.query('SELECT id FROM tools.mcp_server WHERE id = $1', [s.serverId]);
    expect(direct.rows).toEqual([]);
    const stranger = await withUserContext(pool, newUlid(), (c) =>
      c.query('SELECT id FROM tools.mcp_server WHERE id = $1', [s.serverId]),
    );
    expect(stranger.rows).toEqual([]);
    const stale = await listStaleListed(pool, [current], BATCH);
    expect(stale.filter((r) => r.id === s.serverId)).toEqual([
      { id: s.serverId, owner_id: s.userId, listed_id: 'github' },
    ]);
  });

  it('re-pins a stale server and pauses the changed tool, never approving it', async () => {
    const s = await pinned(previous);
    await repinStaleListed(pool, [current], log, BATCH);
    expect(await revisionOf(s.userId, s.serverId)).toEqual({
      listed_revision: currentRevision(),
      approval_status: 'pending_reapproval',
    });
    expect(await statuses(s.userId, s.serverId, CHANGED_TOOL)).toEqual([
      [1, 'paused'],
      [2, 'paused'],
    ]);
    expect(await statuses(s.userId, s.serverId, 'list_issues')).toEqual([[1, 'approved']]);
    const again = await listStaleListed(pool, [current], BATCH);
    expect(again.map((r) => r.id)).not.toContain(s.serverId);
  });

  it('leaves a current server untouched', async () => {
    const s = await pinned(current);
    const before = await revisionOf(s.userId, s.serverId);
    await repinStaleListed(pool, [current], log, BATCH);
    expect(await revisionOf(s.userId, s.serverId)).toEqual(before);
    expect(await statuses(s.userId, s.serverId, CHANGED_TOOL)).toEqual([[1, 'approved']]);
  });
});
