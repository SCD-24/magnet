import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createMcpAdmin } from './mcp-admin.js';
import { createListMcpServers } from './mcp-list.js';
import { codeOf, ctx, ctxOf, logger, post, search } from './test-support.js';

describe.skipIf(!process.env.DATABASE_URL)(
  'ListMcpServers against Postgres (needs DATABASE_URL)',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const admin = createMcpAdmin(pool, logger, () => Promise.resolve([search, post]));
    const list = createListMcpServers(pool);
    const owner = newUlid();
    const other = newUlid();

    afterAll(async () => {
      await pool.end();
    });

    async function register(userId: string, prefix: string) {
      const target = {
        userId,
        url: `https://${prefix}.example.com`,
        credentialHandle: `h_${prefix}`,
      };
      const preview = await admin.previewMcpServer(target, ctx);
      const riskClasses = { search: 'read' };
      const req = {
        ...target,
        authMethod: 'bearer',
        riskClasses,
        expectedSchemaHash: preview.schemaHash ?? '',
        prefix,
      };
      return admin.registerMcpServer(req, ctx);
    }

    it('lists own servers with all fields and tools, never another user’s', async () => {
      const mine = await register(owner, 'mine');
      await register(other, 'theirs');
      const res = await list({ userId: owner }, ctx);
      expect(res.servers).toHaveLength(1);
      const [s] = res.servers ?? [];
      expect(s).toMatchObject({
        id: mine.id,
        name: '',
        url: 'https://mine.example.com',
        prefix: 'mine',
        credentialHandle: 'h_mine',
        schemaHash: mine.schemaHash,
        listedId: '',
      });
      const tools = Object.fromEntries((s?.tools ?? []).map((t) => [t.name, t]));
      expect(Object.keys(tools).sort()).toEqual(['mine_post_msg', 'mine_search']);
      expect(tools.mine_search).toMatchObject({ description: 'Searches', riskClass: 'read' });
      expect(tools.mine_post_msg).toMatchObject({ description: 'Posts', riskClass: 'spend' });
      for (const t of mine.tools ?? []) {
        expect(tools[t.name ?? '']).toMatchObject({ toolId: t.toolId, version: t.version });
        expect(t.toolId).not.toBe('');
        expect(t.version).toBeGreaterThan(0);
      }
    });

    it('reports the listed connector id for a server connected from the catalogue', async () => {
      const user = newUlid();
      const listed = await register(user, 'cat');
      await withUserContext(pool, user, (c) =>
        c.query('UPDATE tools.mcp_server SET listed_id = $2 WHERE id = $1', [listed.id, 'acme']),
      );
      const res = await list({ userId: user }, ctx);
      expect(res.servers).toHaveLength(1);
      expect(res.servers?.[0]).toMatchObject({ id: listed.id, listedId: 'acme' });
    });

    it('does not return another owner’s row when asked as that owner', async () => {
      const res = await list({ userId: other }, ctx);
      expect((res.servers ?? []).map((s) => s.prefix)).toEqual(['theirs']);
      expect((await list({ userId: newUlid() }, ctx)).servers).toEqual([]);
    });

    it('omits revoked servers and keeps pending_reapproval ones', async () => {
      const user = newUlid();
      const gone = await register(user, 'gone');
      const pending = await register(user, 'pend');
      await withUserContext(pool, user, async (c) => {
        await c.query("UPDATE tools.mcp_server SET status = 'revoked' WHERE id = $1", [gone.id]);
        await c.query(
          "UPDATE tools.mcp_server SET approval_status = 'pending_reapproval' WHERE id = $1",
          [pending.id],
        );
      });
      const res = await list({ userId: user }, ctx);
      expect((res.servers ?? []).map((s) => s.id)).toEqual([pending.id]);
    });

    it('refuses a caller other than platform-api and an empty user_id', async () => {
      const agent = ctxOf(spiffeId('agent-runtime'));
      expect(await codeOf(list({ userId: owner }, agent))).toBe(Code.PermissionDenied);
      expect(await codeOf(list({ userId: '' }, ctx))).toBe(Code.InvalidArgument);
    });
  },
);
