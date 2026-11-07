import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createConnectionsAdmin } from './connections-admin.js';
import { createListedAdmin } from './listed-admin.js';
import { loadListedConnectors } from './listed-connectors.js';
import type { ListedConnector } from './listed-connectors.js';
import { schemaHash } from './mcp-introspector.js';
import { ctx, logger } from './test-support.js';

describe.skipIf(!process.env.DATABASE_URL)(
  'ListedAdmin against Postgres (needs DATABASE_URL)',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const conns = createConnectionsAdmin(pool, logger);
    const owner = newUlid();
    const other = newUlid();
    let github: ListedConnector;
    let admin: ReturnType<typeof createListedAdmin>;

    beforeAll(async () => {
      const { connectors } = await loadListedConnectors();
      github = connectors.find((c) => c.id === 'github') as ListedConnector;
      admin = createListedAdmin(pool, logger, connectors);
    });

    afterAll(async () => {
      await pool.end();
    });

    async function createConnection(userId: string): Promise<string> {
      const req = { userId, name: 'Work', authKind: 'oauth', host: 'github.com' };
      const conn = await conns.createConnection(
        { ...req, provider: 'github', scopes: [], vaultRef: '' },
        ctx,
      );
      return conn.id ?? '';
    }

    async function serverRows(userId: string) {
      return withUserContext(pool, userId, async (c) => {
        const res = await c.query<{ id: string; listed_id: string; listed_revision: string }>(
          'SELECT id, listed_id, listed_revision FROM tools.mcp_server WHERE owner_id = $1',
          [userId],
        );
        return res.rows;
      });
    }

    it('lists the release connectors with their pinned tools', () => {
      const res = admin.listListedConnectors({ userId: owner }, ctx);
      const listed = res.connectors?.find((c) => c.id === 'github');
      expect(listed?.toolPrefix).toBe('github');
      expect(listed?.tools).toEqual(github.tools);
    });

    it('pins exactly the release tools for the caller own connection', async () => {
      const connectionId = await createConnection(owner);
      const server = await admin.connectListed(
        { userId: owner, listedId: 'github', connectionId },
        ctx,
      );
      const pinned = (server.tools ?? []).map((t) => [t.name, t.description, t.riskClasses]);
      const expected = github.tools.map((t) => [
        `github_${t.name}`,
        t.description,
        { call: t.riskClass },
      ]);
      expect(pinned.sort()).toEqual(expected.sort());
      const hash = schemaHash(
        github.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: {} })),
      );
      expect(server.schemaHash).toBe(hash);
      expect(await serverRows(owner)).toEqual([
        { id: server.id, listed_id: 'github', listed_revision: hash },
      ]);
      const conn = await conns.listConnections({ userId: owner }, ctx);
      expect(conn.connections?.map((c) => c.mcpServerId)).toEqual([server.id]);
    });

    it("refuses another tenant's connection id and writes nothing", async () => {
      // A caller with no servers yet, so no other check (such as prefix_in_use) can answer first.
      const caller = newUlid();
      const foreign = await createConnection(other);
      const err = await admin
        .connectListed({ userId: caller, listedId: 'github', connectionId: foreign }, ctx)
        .catch((e: unknown) => ConnectError.from(e));
      expect(err).toBeInstanceOf(ConnectError);
      const { code, rawMessage } = err as ConnectError;
      expect([code, rawMessage]).toEqual([Code.NotFound, 'unknown connection']);
      expect(await serverRows(caller)).toEqual([]);
      expect(await serverRows(other)).toEqual([]);
      const conn = await conns.listConnections({ userId: other }, ctx);
      expect(conn.connections?.map((c) => c.mcpServerId)).toEqual(['']);
    });

    it('NotFound for an unknown listed connector', async () => {
      const connectionId = await createConnection(owner);
      const err = await admin
        .connectListed({ userId: owner, listedId: 'nope', connectionId }, ctx)
        .catch((e: unknown) => ConnectError.from(e));
      expect((err as ConnectError).code).toBe(Code.NotFound);
    });
  },
);
