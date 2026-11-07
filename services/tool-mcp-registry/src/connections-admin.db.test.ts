import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createConnectionsAdmin } from './connections-admin.js';
import { createConnectionsWrite } from './connections-write.js';
import { createMcpAdmin } from './mcp-admin.js';
import { schemaHash } from './mcp-introspector.js';
import { codeOf, ctx, logger, search } from './test-support.js';

describe.skipIf(!process.env.DATABASE_URL)(
  'ConnectionsAdmin against Postgres (needs DATABASE_URL)',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const mcp = createMcpAdmin(pool, logger, () => Promise.resolve([search]));
    const conns = createConnectionsAdmin(pool, logger);
    const writes = createConnectionsWrite(pool, logger);
    const hash = schemaHash([search]);

    afterAll(async () => {
      await pool.end();
    });

    async function register(userId: string, prefix: string, credentialHandle = '') {
      const req = { userId, url: 'https://mcp.example.com', authMethod: '', credentialHandle };
      const server = await mcp.registerMcpServer(
        { ...req, riskClasses: { search: 'read' }, expectedSchemaHash: hash, prefix },
        ctx,
      );
      return { id: server.id ?? '', toolIds: (server.tools ?? []).map((t) => t.toolId) };
    }

    async function createConnection(userId: string) {
      const req = { userId, name: 'Acme', authKind: 'api_key', host: 'MCP.example.com' };
      const conn = await conns.createConnection(
        { ...req, provider: 'acme', scopes: [], vaultRef: '' },
        ctx,
      );
      return { ...conn, id: conn.id ?? '' };
    }

    async function statuses(userId: string, serverId: string) {
      return withUserContext(pool, userId, async (c) => {
        const s = await c.query<{ status: string }>(
          'SELECT status FROM tools.mcp_server WHERE id = $1',
          [serverId],
        );
        const v = await c.query<{ status: string }>(
          `SELECT v.status FROM tools.tool_version v JOIN tools.tool t ON t.id = v.tool_id
         WHERE t.mcp_server_id = $1`,
          [serverId],
        );
        return { server: s.rows[0]?.status, tools: v.rows.map((r) => r.status) };
      });
    }

    it('disconnect revokes that server and its tools only, and frees its prefix', async () => {
      const user = newUlid();
      const other = newUlid();
      const gone = await register(user, 'acme');
      const kept = await register(user, 'keep');
      const theirs = await register(other, 'acme');
      const res = await conns.disconnectMcpServer({ userId: user, serverId: gone.id }, ctx);
      expect(res.revokedToolIds).toEqual(gone.toolIds);
      expect(await statuses(user, gone.id)).toEqual({ server: 'revoked', tools: ['revoked'] });
      expect(await statuses(user, kept.id)).toEqual({ server: 'active', tools: ['approved'] });
      expect(await statuses(other, theirs.id)).toEqual({ server: 'active', tools: ['approved'] });
      const again = await register(user, 'acme');
      expect(again.id).not.toBe(gone.id);
    });

    it('disconnect of another tenant server is NotFound and changes nothing', async () => {
      const owner = newUlid();
      const server = await register(owner, 'mine');
      const code = await codeOf(
        conns.disconnectMcpServer({ userId: newUlid(), serverId: server.id }, ctx),
      );
      expect(code).toBe(Code.NotFound);
      expect(await statuses(owner, server.id)).toEqual({ server: 'active', tools: ['approved'] });
    });

    it('register with conn.<id> stores the handle and links the connection', async () => {
      const user = newUlid();
      const conn = await createConnection(user);
      expect([conn.host, conn.status, conn.mcpServerId]).toEqual(['mcp.example.com', 'active', '']);
      const server = await register(user, 'bound', `conn.${conn.id}`);
      const row = await withUserContext(pool, user, (c) =>
        c.query('SELECT credential_handle FROM tools.mcp_server WHERE id = $1', [server.id]),
      );
      expect(row.rows[0]).toEqual({ credential_handle: `conn.${conn.id}` });
      const listed = await conns.listConnections({ userId: user }, ctx);
      expect((listed.connections ?? []).map((c) => [c.id, c.mcpServerId])).toEqual([
        [conn.id, server.id],
      ]);
      expect(await codeOf(register(user, 'twice', `conn.${conn.id}`))).toBe(
        Code.FailedPrecondition,
      );
      await conns.disconnectMcpServer({ userId: user, serverId: server.id }, ctx);
      await register(user, 'rebound', `conn.${conn.id}`);
    });

    it('register refuses a connection of another user, an inactive one or a malformed id', async () => {
      const user = newUlid();
      const foreign = await createConnection(newUlid());
      expect(await codeOf(register(user, 'x', `conn.${foreign.id}`))).toBe(Code.NotFound);
      const conn = await createConnection(user);
      const set = { userId: user, connectionId: conn.id };
      await conns.setConnectionStatus({ ...set, status: 'needs_reconnect' }, ctx);
      expect(await codeOf(register(user, 'x', `conn.${conn.id}`))).toBe(Code.FailedPrecondition);
      expect(await codeOf(register(user, 'x', 'conn.nope'))).toBe(Code.InvalidArgument);
    });

    it('set status: a revoked connection stays revoked and leaves the list', async () => {
      const user = newUlid();
      const conn = await createConnection(user);
      const set = { userId: user, connectionId: conn.id };
      const revoked = await conns.setConnectionStatus({ ...set, status: 'revoked' }, ctx);
      expect(revoked.status).toBe('revoked');
      expect(await codeOf(conns.setConnectionStatus({ ...set, status: 'active' }, ctx))).toBe(
        Code.FailedPrecondition,
      );
      expect((await conns.listConnections({ userId: user }, ctx)).connections).toEqual([]);
      const missing = { userId: user, connectionId: newUlid(), status: 'active' };
      expect(await codeOf(conns.setConnectionStatus(missing, ctx))).toBe(Code.NotFound);
    });

    it('set write enabled: off by default, toggles, and is listed', async () => {
      const user = newUlid();
      const conn = await createConnection(user);
      expect(conn.writeEnabled).toBe(false);
      const set = { userId: user, connectionId: conn.id };
      const on = await writes.setConnectionWriteEnabled({ ...set, writeEnabled: true }, ctx);
      expect([on.id, on.writeEnabled, on.status]).toEqual([conn.id, true, 'active']);
      const listed = await conns.listConnections({ userId: user }, ctx);
      expect((listed.connections ?? []).map((c) => c.writeEnabled)).toEqual([true]);
      const off = await writes.setConnectionWriteEnabled({ ...set, writeEnabled: false }, ctx);
      expect(off.writeEnabled).toBe(false);
    });

    it('set write enabled on another tenant connection is NotFound and changes nothing', async () => {
      const owner = newUlid();
      const conn = await createConnection(owner);
      const req = { userId: newUlid(), connectionId: conn.id, writeEnabled: true };
      expect(await codeOf(writes.setConnectionWriteEnabled(req, ctx))).toBe(Code.NotFound);
      const listed = await conns.listConnections({ userId: owner }, ctx);
      expect((listed.connections ?? []).map((c) => c.writeEnabled)).toEqual([false]);
      const bad = { userId: owner, connectionId: 'nope', writeEnabled: true };
      expect(await codeOf(writes.setConnectionWriteEnabled(bad, ctx))).toBe(Code.InvalidArgument);
    });
  },
);
