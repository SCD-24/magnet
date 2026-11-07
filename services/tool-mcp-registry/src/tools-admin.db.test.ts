import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { classes, codeOf, ctx, logger, registerReq, schemaJson } from './test-support.js';
import { createToolsAdmin } from './tools-admin.js';
import { createGetToolRisk } from './tool-risk.js';

describe.skipIf(!process.env.DATABASE_URL)(
  'ToolAdmin against Postgres (needs DATABASE_URL)',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const admin = createToolsAdmin(pool, logger);
    const risk = createGetToolRisk(pool, logger);
    const user = newUlid();
    const other = newUlid();

    // tool_version rows are immutable (no DELETE); ids are unique per run, so rows stay.
    afterAll(async () => {
      await pool.end();
    });

    async function registered(): Promise<string> {
      return (await admin.registerTool(registerReq(user), ctx)).toolId as string;
    }

    it('registers an approved version that the Guard can use immediately', async () => {
      const tv = await admin.registerTool(registerReq(user), ctx);
      expect(tv).toMatchObject({
        version: 1,
        status: 'approved',
        redteamStatus: 'not_required',
      });
      const ref = `${tv.toolId}@1:fetch`;
      expect((await risk({ userId: user, toolRef: ref })).allowedDomains).toEqual(['example.com']);
    });

    it('publishes immutable increasing versions for the owner only', async () => {
      const toolId = await registered();
      const pub = {
        userId: user,
        toolId,
        description: 'v2',
        schemaJson,
        riskClasses: { fetch: 'read', send: 'write-reversible' },
      };
      const v2 = await admin.publishToolVersion(pub, ctx);
      expect(v2).toMatchObject({ version: 2, status: 'approved', redteamStatus: 'not_required' });
      const v1 = await admin.getTool({ userId: user, toolId, version: 1 }, ctx);
      expect(v1.riskClasses).toEqual(classes);
      expect((await admin.getTool({ userId: user, toolId, version: 0 }, ctx)).version).toBe(2);
      expect(await codeOf(admin.publishToolVersion({ ...pub, userId: other }, ctx))).toBe(
        Code.NotFound,
      );
      expect(await codeOf(admin.getTool({ userId: other, toolId, version: 1 }, ctx))).toBe(
        Code.NotFound,
      );
    });

    it('rejects code tools on register and publish with tool_kind_unsupported and writes no row', async () => {
      const unsupported = async (p: Promise<unknown>) => {
        const err = ConnectError.from(await p.catch((e) => e));
        return [err.code, err.rawMessage];
      };
      const count = (id: string) =>
        withUserContext(pool, user, async (c) => {
          const r = await c.query(
            'SELECT count(*)::int AS n FROM tools.tool_version WHERE tool_id = $1',
            [id],
          );
          return r.rows[0].n as number;
        });
      const expected = [Code.FailedPrecondition, 'tool_kind_unsupported'];
      const name = `code-${newUlid()}`;
      expect(
        await unsupported(admin.registerTool(registerReq(user, { kind: 'code', name }), ctx)),
      ).toEqual(expected);
      const listed = await admin.listTools({ userId: user, pageSize: 100, pageToken: '' }, ctx);
      expect((listed.tools ?? []).map((t) => t.name)).not.toContain(name);

      const toolId = newUlid();
      await withUserContext(pool, user, async (c) => {
        await c.query(
          "INSERT INTO tools.tool (id, owner_id, kind, name, oauth_connection_id) VALUES ($1, $2, 'code', 'legacy code', NULL)",
          [toolId, user],
        );
      });
      const pub = { userId: user, toolId, description: 'v1', schemaJson, riskClasses: classes };
      expect(await unsupported(admin.publishToolVersion(pub, ctx))).toEqual(expected);
      expect(await count(toolId)).toBe(0);
    });

    it('publishing after revocation is tool_revoked', async () => {
      const connection = newUlid();
      await withUserContext(pool, user, async (c) => {
        await c.query(
          "INSERT INTO tools.oauth_connection (id, user_id, provider, scopes, vault_ref, status) VALUES ($1, $2, 'p', '{}', 'v', 'active')",
          [connection, user],
        );
      });
      const over = { oauthConnectionId: connection };
      const tv = await admin.registerTool(registerReq(user, over), ctx);
      await admin.revokeConnectionTools({ userId: user, oauthConnectionId: connection }, ctx);
      const toolId = tv.toolId as string;
      const pub = { userId: user, toolId, description: 'v2', schemaJson, riskClasses: classes };
      const err = ConnectError.from(await admin.publishToolVersion(pub, ctx).catch((e) => e));
      expect(err.code).toBe(Code.FailedPrecondition);
      expect(err.rawMessage).toBe('tool_revoked');
    });

    it('lists the latest version of own tools with paging', async () => {
      const toolId = await registered();
      const seen: string[] = [];
      let pageToken = '';
      do {
        const page = await admin.listTools({ userId: user, pageSize: 100, pageToken }, ctx);
        seen.push(...(page.tools ?? []).map((t) => t.toolId as string));
        pageToken = page.nextPageToken ?? '';
      } while (pageToken !== '');
      expect(seen).toContain(toolId);
      const others = await admin.listTools({ userId: other, pageSize: 100, pageToken: '' }, ctx);
      expect((others.tools ?? []).map((t) => t.toolId)).not.toContain(toolId);
    });

    it('revokes tools bound to an OAuth connection', async () => {
      const connection = newUlid();
      await withUserContext(pool, user, async (c) => {
        await c.query(
          "INSERT INTO tools.oauth_connection (id, user_id, provider, scopes, vault_ref, status) VALUES ($1, $2, 'p', '{}', 'v', 'active')",
          [connection, user],
        );
      });
      const tv = await admin.registerTool(
        registerReq(user, { oauthConnectionId: connection }),
        ctx,
      );
      const unknownConn = registerReq(user, { oauthConnectionId: newUlid() });
      expect(await codeOf(admin.registerTool(unknownConn, ctx))).toBe(Code.NotFound);
      const res = await admin.revokeConnectionTools(
        { userId: user, oauthConnectionId: connection },
        ctx,
      );
      expect(res.revokedToolIds).toEqual([tv.toolId]);
      const got = await admin.getTool(
        { userId: user, toolId: tv.toolId as string, version: 1 },
        ctx,
      );
      expect(got.status).toBe('revoked');
      const again = await admin.revokeConnectionTools(
        { userId: user, oauthConnectionId: connection },
        ctx,
      );
      expect(again.revokedToolIds).toEqual([]);
    });
  },
);
