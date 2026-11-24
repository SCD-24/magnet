import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createConnectionsAdmin } from './connections-admin.js';
import { createMcpAdmin, pinServer } from './mcp-admin.js';
import { mcpToolId, schemaHash } from './mcp-introspector.js';
import type { McpToolInfo } from './mcp-introspector.js';
import { createGetMcpServerChanges } from './mcp-refresh.js';
import { ctx, logger, post, search } from './test-support.js';

const extra: McpToolInfo = { name: 'extra', description: 'Extra things', inputSchema: { e: 1 } };

describe.skipIf(!process.env.DATABASE_URL)('MCP refresh and approval against Postgres', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let served: McpToolInfo[] = [];
  const admin = createMcpAdmin(pool, logger, () => Promise.resolve(served));
  const handler = createGetMcpServerChanges(pool);
  const getChanges = async (req: { userId: string; serverId: string; connectionId: string }) => {
    const res = await handler(req, ctx);
    return { serverId: res.serverId, schemaHash: res.schemaHash ?? '', changes: res.changes ?? [] };
  };
  const conns = createConnectionsAdmin(pool, logger);

  afterAll(async () => {
    await pool.end();
  });

  /** A new user with a server pinned on [search, post]; search is 'read', post defaults to spend. */
  async function setup(credentialHandle = 'h1') {
    const user = newUlid();
    served = [search, post];
    const req = { userId: user, url: 'https://mcp.example.com', authMethod: 'bearer' };
    const server = await admin.registerMcpServer(
      {
        ...{ ...req, credentialHandle, riskClasses: { search: 'read' } },
        ...{ expectedSchemaHash: schemaHash([search, post]), prefix: 'pfx' },
      },
      ctx,
    );
    const id = server.id ?? '';
    const refresh = () => admin.refreshMcpServer({ userId: user, serverId: id }, ctx);
    const changes = (userId = user) => getChanges({ userId, serverId: id, connectionId: '' });
    return { user, id, refresh, changes };
  }

  async function versions(user: string, serverId: string, name: string) {
    const res = await withUserContext(pool, user, (c) =>
      c.query<{ version: number; status: string; description: string; risk_classes: unknown }>(
        `SELECT version, status, description, risk_classes FROM tools.tool_version
         WHERE tool_id = $1 ORDER BY version`,
        [mcpToolId(serverId, name)],
      ),
    );
    return res.rows;
  }

  async function serverRow(user: string, id: string) {
    const res = await withUserContext(pool, user, (c) =>
      c.query<{ approval_status: string; last_refreshed_at: Date | null }>(
        'SELECT approval_status, last_refreshed_at FROM tools.mcp_server WHERE id = $1',
        [id],
      ),
    );
    return res.rows[0];
  }

  async function rejection(p: Promise<unknown>): Promise<ConnectError> {
    return ConnectError.from(await p.catch((e: unknown) => e));
  }

  it('an unchanged server is a no-op that records the refresh time', async () => {
    const s = await setup();
    const view = await s.refresh();
    expect(view.approvalStatus).toBe('approved');
    expect((await serverRow(s.user, s.id))?.last_refreshed_at).not.toBeNull();
    expect((await s.changes()).changes).toEqual([]);
  });

  it('a schema change pauses only that tool and leaves the others live', async () => {
    const s = await setup();
    served = [{ ...search, inputSchema: { a: 2 } }, post];
    const view = await s.refresh();
    expect(view.approvalStatus).toBe('pending_reapproval');
    expect((await versions(s.user, s.id, 'search')).map((v) => v.status)).toEqual(['paused']);
    expect((await versions(s.user, s.id, 'post:msg')).map((v) => v.status)).toEqual(['approved']);
    const { changes } = await s.changes();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ name: 'search', kind: 'schema_changed', paused: true });
    expect(changes[0]?.oldSchemaHash).not.toBe(changes[0]?.newSchemaHash);
  });

  it('a description-only change keeps the version live with the new text pending', async () => {
    const s = await setup();
    served = [search, { ...post, description: 'Posts loudly' }];
    await s.refresh();
    expect(await versions(s.user, s.id, 'post:msg')).toMatchObject([
      { version: 1, status: 'approved', description: 'Posts' },
    ]);
    const { changes } = await s.changes();
    expect(changes.map((c) => [c.name, c.kind, c.oldDescription, c.newDescription])).toEqual([
      ['post:msg', 'description_changed', 'Posts', 'Posts loudly'],
    ]);
    expect(changes[0]?.paused).toBe(false);
    expect(changes[0]?.proposedClass).toBe('spend');
  });

  it('a new tool stays pending and gets no version', async () => {
    const s = await setup();
    served = [search, post, extra];
    const view = await s.refresh();
    expect(await versions(s.user, s.id, 'extra')).toEqual([]);
    expect(view.tools?.map((t) => t.name).sort()).toEqual(['pfx_post_msg', 'pfx_search']);
    const { changes } = await s.changes();
    expect(changes.map((c) => [c.name, c.kind, c.oldDescription])).toEqual([['extra', 'new', '']]);
  });

  it('a removed tool is revoked at once', async () => {
    const s = await setup();
    served = [search];
    await s.refresh();
    expect((await versions(s.user, s.id, 'post:msg')).map((v) => v.status)).toEqual(['revoked']);
    expect((await versions(s.user, s.id, 'search')).map((v) => v.status)).toEqual(['approved']);
    const { changes } = await s.changes();
    expect(changes.map((c) => [c.name, c.kind, c.newDescription])).toEqual([
      ['post:msg', 'removed', ''],
    ]);
  });

  it('a schema that changes back before approval resumes the tool', async () => {
    const s = await setup();
    served = [{ ...search, inputSchema: { a: 2 } }, post];
    await s.refresh();
    served = [search, post];
    const view = await s.refresh();
    expect(view.approvalStatus).toBe('approved');
    expect((await versions(s.user, s.id, 'search')).map((v) => v.status)).toEqual(['approved']);
    expect((await s.changes()).changes).toEqual([]);
  });

  it('approve creates version+1 with the supplied classes and clears the pause and pending', async () => {
    const s = await setup();
    served = [
      { ...search, inputSchema: { a: 2 } },
      { ...post, description: 'Posts loudly' },
      extra,
    ];
    await s.refresh();
    const { schemaHash: expected } = await s.changes();
    const riskClasses = { search: 'write-reversible', 'post:msg': 'read' };
    const req = { userId: s.user, serverId: s.id, riskClasses, expectedSchemaHash: expected };
    const view = await admin.approveMcpServerChange(req, ctx);
    expect(view.approvalStatus).toBe('approved');
    expect(view.schemaHash).toBe(expected);
    const searchRows = await versions(s.user, s.id, 'search');
    expect(searchRows.map((v) => [v.version, v.status])).toEqual([
      [1, 'paused'],
      [2, 'approved'],
    ]);
    expect(searchRows[1]?.risk_classes).toEqual({ call: 'write-reversible' });
    expect(await versions(s.user, s.id, 'post:msg')).toMatchObject([
      { version: 1, status: 'approved', description: 'Posts' },
      {
        version: 2,
        status: 'approved',
        description: 'Posts loudly',
        risk_classes: { call: 'read' },
      },
    ]);
    expect(await versions(s.user, s.id, 'extra')).toMatchObject([
      { version: 1, status: 'approved', risk_classes: { call: 'spend' } },
    ]);
    expect(await s.changes()).toMatchObject({ schemaHash: '', changes: [] });
    expect((await s.refresh()).approvalStatus).toBe('approved');
  });

  it('approve refuses a hash other than the pending one and writes nothing', async () => {
    const s = await setup();
    served = [search, post, extra];
    await s.refresh();
    const req = { userId: s.user, serverId: s.id, riskClasses: {}, expectedSchemaHash: 'stale' };
    const err = await rejection(admin.approveMcpServerChange(req, ctx));
    expect([err.code, err.rawMessage]).toEqual([
      Code.FailedPrecondition,
      'schema_changed_since_review',
    ]);
    expect(await versions(s.user, s.id, 'extra')).toEqual([]);
    expect((await serverRow(s.user, s.id))?.approval_status).toBe('pending_reapproval');
  });

  it('approve without a pending change is no_pending_change', async () => {
    const s = await setup();
    const req = { userId: s.user, serverId: s.id, riskClasses: {}, expectedSchemaHash: '' };
    const err = await rejection(admin.approveMcpServerChange(req, ctx));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'no_pending_change']);
  });

  it("GetMcpServerChanges answers only the caller's own servers", async () => {
    const s = await setup();
    served = [search, post, extra];
    await s.refresh();
    const err = await rejection(s.changes(newUlid()));
    expect(err.code).toBe(Code.NotFound);
    const refresh = admin.refreshMcpServer({ userId: newUlid(), serverId: s.id }, ctx);
    expect((await rejection(refresh)).code).toBe(Code.NotFound);
    expect((await s.changes()).changes).toHaveLength(1);
  });

  it('GetMcpServerChanges resolves a server through its connection', async () => {
    const user = newUlid();
    const connReq = { userId: user, name: 'Acme', authKind: 'api_key', host: 'mcp.example.com' };
    const conn = await conns.createConnection(
      { ...connReq, provider: 'acme', scopes: [], vaultRef: '' },
      ctx,
    );
    const pinReq = { userId: user, url: 'https://mcp.example.com', authMethod: 'bearer' };
    const pinned = { ...pinReq, credentialHandle: `conn.${conn.id ?? ''}`, prefix: 'cn' };
    const server = await pinServer(
      pool,
      { ...pinned, riskClasses: {}, expectedSchemaHash: '' },
      [search],
      schemaHash([search]),
    );
    served = [search, extra];
    await admin.refreshMcpServer({ userId: user, serverId: server.id ?? '' }, ctx);
    const res = await getChanges({ userId: user, serverId: '', connectionId: conn.id ?? '' });
    expect(res.serverId).toBe(server.id);
    expect(res.changes.map((c) => c.kind)).toEqual(['new']);
    const other = getChanges({ userId: newUlid(), serverId: '', connectionId: conn.id ?? '' });
    expect((await rejection(other)).code).toBe(Code.NotFound);
  });

  describe('two names that sanitize alike (#868)', () => {
    const dot: McpToolInfo = { name: 'files.read', description: 'Reads', inputSchema: { d: 1 } };
    const colon: McpToolInfo = {
      name: 'files:read',
      description: 'Reads too',
      inputSchema: { c: 1 },
    };

    async function pinned(tools: McpToolInfo[]) {
      const user = newUlid();
      served = tools;
      const riskClasses = Object.fromEntries(tools.map((t) => [t.name, 'read']));
      const server = await admin.registerMcpServer(
        {
          ...{ userId: user, url: 'https://mcp.example.com', authMethod: 'bearer' },
          ...{ credentialHandle: 'h1', riskClasses, prefix: 'pfx' },
          expectedSchemaHash: schemaHash(tools),
        },
        ctx,
      );
      const id = server.id ?? '';
      const approve = async (names: string[]) => {
        const { schemaHash: expected } = await getChanges({
          userId: user,
          serverId: id,
          connectionId: '',
        });
        const classes = Object.fromEntries(names.map((n) => [n, 'read']));
        const req = {
          userId: user,
          serverId: id,
          riskClasses: classes,
          expectedSchemaHash: expected,
        };
        await admin.approveMcpServerChange(req, ctx);
      };
      const refresh = () => admin.refreshMcpServer({ userId: user, serverId: id }, ctx);
      const rows = async () =>
        (
          await withUserContext(pool, user, (c) =>
            c.query<{ tool_id: string; version: number; status: string; mcp_tool: string }>(
              `SELECT v.tool_id, v.version, v.status, v.schema->>'mcp_tool' AS mcp_tool
               FROM tools.tool_version v JOIN tools.tool t ON t.id = v.tool_id
               WHERE t.mcp_server_id = $1 ORDER BY v.tool_id, v.version`,
              [id],
            ),
          )
        ).rows;
      return { user, id, approve, refresh, rows };
    }

    it('a refresh that changes a tool id still pauses the old approved row whose schema changed', async () => {
      const s = await pinned([dot]);
      const oldId = mcpToolId(s.id, dot.name);
      served = [{ ...dot, inputSchema: { d: 2 } }, colon];
      await s.refresh();
      const old = (await s.rows()).filter((r) => r.tool_id === oldId);
      expect(old.map((r) => [r.mcp_tool, r.status])).toEqual([['files.read', 'paused']]);
    });

    it('a revoked id is never reused for a different raw name', async () => {
      const s = await pinned([dot]);
      const oldId = mcpToolId(s.id, dot.name);
      served = [dot, colon];
      await s.refresh();
      await s.approve([dot.name, colon.name]);
      served = [colon];
      await s.refresh();
      await s.approve([colon.name]);
      const rows = await s.rows();
      expect(rows.filter((r) => r.tool_id === oldId).map((r) => [r.mcp_tool, r.status])).toEqual([
        ['files.read', 'revoked'],
      ]);
      const live = rows.filter((r) => r.status === 'approved');
      expect(live.map((r) => r.mcp_tool)).toEqual(['files:read']);
      expect(live[0]?.tool_id).not.toBe(oldId);
      expect(live[0]?.tool_id).toMatch(/^mcp_[0-9A-Z]{26}_files_read_[0-9a-f]{8}$/);
    });
  });

  it('a listed server is not refreshed from the live server', async () => {
    const user = newUlid();
    const req = { userId: user, url: 'https://mcp.example.com', authMethod: 'oauth' };
    const hash = schemaHash([search]);
    const listedReq = { ...req, credentialHandle: '', riskClasses: {}, expectedSchemaHash: hash };
    const server = await pinServer(pool, { ...listedReq, prefix: 'ls' }, [search], hash, {
      id: 'github',
      revision: hash,
    });
    served = [{ ...search, inputSchema: { a: 2 } }];
    const err = await rejection(
      admin.refreshMcpServer({ userId: user, serverId: server.id ?? '' }, ctx),
    );
    expect([err.code, err.rawMessage]).toEqual([
      Code.FailedPrecondition,
      'listed_server_not_reviewable',
    ]);
    expect((await versions(user, server.id ?? '', 'search')).map((v) => v.status)).toEqual([
      'approved',
    ]);
  });
});
