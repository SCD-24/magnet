import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createMcpAdmin } from './mcp-admin.js';
import { ctx, logger, post, search } from './test-support.js';

describe.skipIf(!process.env.DATABASE_URL)('McpAdmin against Postgres (needs DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const admin = createMcpAdmin(pool, logger, () => Promise.resolve([search, post]));
  const user = newUlid();

  afterAll(async () => {
    await pool.end();
  });

  async function counts(): Promise<{ servers: number; versions: number }> {
    return withUserContext(pool, user, async (c) => {
      const s = await c.query<{ n: string }>('SELECT count(*) AS n FROM tools.mcp_server');
      const v = await c.query<{ n: string }>(
        "SELECT count(*) AS n FROM tools.tool_version WHERE tool_id LIKE 'mcp\\_%'",
      );
      return { servers: Number(s.rows[0]?.n), versions: Number(v.rows[0]?.n) };
    });
  }

  it('register, refresh and approve fail tool_kind_unsupported and write nothing', async () => {
    const before = await counts();
    const calls = [
      admin.registerMcpServer(
        {
          userId: user,
          url: 'https://mcp.example.com',
          authMethod: 'bearer',
          credentialHandle: 'h1',
          riskClasses: { search: 'read', 'post:msg:send': 'spend' },
        },
        ctx,
      ),
      admin.refreshMcpServer({ userId: user, serverId: newUlid() }, ctx),
      admin.approveMcpServerChange({ userId: user, serverId: newUlid(), riskClasses: {} }, ctx),
    ];
    for (const call of calls) {
      const err = ConnectError.from(await call.catch((e) => e));
      expect(err.code).toBe(Code.FailedPrecondition);
      expect(err.rawMessage).toBe('tool_kind_unsupported');
    }
    expect(await counts()).toEqual(before);
  });
});
