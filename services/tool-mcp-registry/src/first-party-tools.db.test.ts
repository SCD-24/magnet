import { Code, ConnectError, createContextValues, type HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { RiskClass } from '@magnet/guard-proto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { newUlid } from './admin-common.js';
import { createDescribeTools } from './tool-catalog.js';
import { createGetToolRisk } from './tool-risk.js';
import { createToolsAdmin } from './tools-admin.js';

const logger = { info: () => undefined };
const adminCtx = { values: createContextValues() } as unknown as HandlerContext;
const runtimeCtx = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-runtime')),
} as unknown as HandlerContext;
const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

describe.skipIf(!process.env.DATABASE_URL)(
  'first-party tools as seen by the registry (needs DATABASE_URL)',
  () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const risk = createGetToolRisk(pool, logger);
    const describeTools = createDescribeTools(pool, logger);
    const admin = createToolsAdmin(pool, logger);
    const users = [newUlid(), newUlid()] as const;

    beforeAll(() => {
      vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    });

    afterAll(async () => {
      vi.unstubAllEnvs();
      await pool.end();
    });

    it.each(users)('GetToolRisk resolves every seeded action for user %#', async (userId) => {
      const cases: [string, RiskClass, string[], string, number][] = [
        ['web_fetch@1:fetch', RiskClass.READ, ['*'], 'url', 3],
        ['web_search@1:search', RiskClass.READ, ['api.search.brave.com'], '', 0],
        ['files@1:read', RiskClass.READ, ['internal:files'], '', 0],
        ['files@1:view', RiskClass.READ, ['internal:files'], '', 0],
        ['files@1:list', RiskClass.READ, ['internal:files'], '', 0],
        ['files@1:write', RiskClass.WRITE_REVERSIBLE, ['internal:files'], '', 0],
        ['files@1:delete', RiskClass.WRITE_IRREVERSIBLE, ['internal:files'], '', 0],
      ];
      for (const [toolRef, riskClass, domains, destinationArg, maxRedirects] of cases) {
        const info = await risk({ userId, toolRef });
        expect(info, toolRef).toMatchObject({
          riskClass,
          allowedDomains: domains,
          destinationArg,
          maxRedirects,
        });
      }
    });

    it('GetToolRisk reports an action a first-party tool does not have as NotFound', async () => {
      expect(await codeOf(risk({ userId: users[0], toolRef: 'web_fetch@1:search' }))).toBe(
        Code.NotFound,
      );
    });

    it('DescribeTools names the actions web__fetch, web__search and files__<action>', async () => {
      const res = await describeTools(
        {
          userId: users[0],
          refs: [
            { toolId: 'web_fetch', version: 1, actions: ['fetch'] },
            { toolId: 'web_search', version: 1, actions: ['search'] },
            { toolId: 'files', version: 1, actions: ['read', 'list', 'write', 'delete'] },
          ],
        } as never,
        runtimeCtx,
      );
      const byRef = new Map((res.tools ?? []).map((t) => [t.toolRef, t]));
      expect([...byRef.keys()].sort()).toEqual([
        'files@1:delete',
        'files@1:list',
        'files@1:read',
        'files@1:write',
        'web_fetch@1:fetch',
        'web_search@1:search',
      ]);
      expect(byRef.get('web_fetch@1:fetch')).toMatchObject({
        modelName: 'web__fetch',
        destinationArg: 'url',
      });
      expect(byRef.get('web_search@1:search')).toMatchObject({
        modelName: 'web__search',
        destination: 'https://api.search.brave.com/res/v1/web/search',
        credentialHandle: 'web-search',
      });
      expect(byRef.get('files@1:read')).toMatchObject({
        modelName: 'files__read',
        destination: 'internal:files',
      });
      for (const t of byRef.values()) {
        const input = JSON.parse(t.inputSchemaJson as string) as { type: string };
        expect(input.type).toBe('object');
      }
    });

    it('GetTool and ListTools show the global tools to every user', async () => {
      for (const userId of users) {
        const got = await admin.getTool({ userId, toolId: 'files', version: 0 }, adminCtx);
        expect(got).toMatchObject({ toolId: 'files', version: 1, status: 'approved' });
      }
      const seen: string[] = [];
      let pageToken = '';
      do {
        const page = await admin.listTools(
          { userId: users[1], pageSize: 100, pageToken },
          adminCtx,
        );
        seen.push(...(page.tools ?? []).map((t) => t.toolId as string));
        pageToken = page.nextPageToken ?? '';
      } while (pageToken !== '');
      expect(seen).toEqual(expect.arrayContaining(['files', 'web_fetch', 'web_search']));
    });

    it('a user cannot publish a version of a first-party tool', async () => {
      const pub = {
        userId: users[0],
        toolId: 'web_fetch',
        description: 'Fetches pages',
        schemaJson: enc({ actions: ['fetch'], allowed_domains: ['example.com'] }),
        riskClasses: { fetch: 'read' },
      };
      expect(await codeOf(admin.publishToolVersion(pub, adminCtx))).toBe(Code.NotFound);
      const got = await admin.getTool(
        { userId: users[0], toolId: 'web_fetch', version: 0 },
        adminCtx,
      );
      expect(got.version).toBe(1);
    });

    describe('the global catalogue rows are protected from tenants', () => {
      const globalIds = ['web_fetch', 'files'];

      async function statusOf(userId: string, toolId: string) {
        return admin.getTool({ userId, toolId, version: 0 }, adminCtx);
      }

      it('a tenant UPDATE of a global tool_version or tool row affects no rows', async () => {
        const updates = [
          "UPDATE tools.tool_version SET status = 'revoked' WHERE tool_id = $1",
          "UPDATE tools.tool_version SET lint_status = 'failed' WHERE tool_id = $1",
          "UPDATE tools.tool_version SET redteam_status = 'failed' WHERE tool_id = $1",
          "UPDATE tools.tool SET name = 'hijacked' WHERE id = $1",
        ];
        for (const toolId of globalIds) {
          for (const sql of updates) {
            const rows = await withUserContext(pool, users[1], async (c) => {
              return (await c.query(sql, [toolId])).rowCount;
            });
            expect(rows, `${sql} (${toolId})`).toBe(0);
          }
          expect(await statusOf(users[0], toolId)).toMatchObject({
            status: 'approved',
            redteamStatus: 'passed',
          });
        }
      });

      it('RevokeConnectionTools for another connection leaves the global rows approved', async () => {
        const res = await admin.revokeConnectionTools(
          { userId: users[1], oauthConnectionId: newUlid() },
          adminCtx,
        );
        expect(res.revokedToolIds ?? []).toEqual([]);
        for (const toolId of globalIds) {
          expect(await statusOf(users[1], toolId)).toMatchObject({ status: 'approved' });
        }
      });

      it('only the system context (empty user id) can record a red-team result on a global row', async () => {
        const base = { toolId: 'web_fetch', version: 1, reportRef: 'r' };
        await admin.recordRedteamResult({ ...base, userId: '', passed: true }, adminCtx);
        expect(await statusOf(users[0], 'web_fetch')).toMatchObject({
          status: 'approved',
          redteamStatus: 'passed',
        });
        try {
          await admin.recordRedteamResult({ ...base, userId: '', passed: false }, adminCtx);
          expect(await statusOf(users[0], 'web_fetch')).toMatchObject({
            status: 'pending_approval',
            redteamStatus: 'failed',
          });
          // A tenant naming a global row cannot touch it: the owner filter finds nothing.
          const asTenant = { ...base, userId: users[1], passed: true };
          expect(await codeOf(admin.recordRedteamResult(asTenant, adminCtx))).toBe(Code.NotFound);
        } finally {
          // Restore the seed row: a pass re-approves a pending_approval non-MCP version.
          await admin.recordRedteamResult({ ...base, userId: '', passed: true }, adminCtx);
        }
        expect(await statusOf(users[0], 'web_fetch')).toMatchObject({
          status: 'approved',
          redteamStatus: 'passed',
        });
      });

      it('an owner can update their own tool version and no other tenant can', async () => {
        const tv = await admin.registerTool(
          {
            userId: users[0],
            kind: 'http',
            name: 'Own tool',
            description: 'Fetches pages',
            schemaJson: enc({ actions: ['fetch'], allowed_domains: ['example.com'] }),
            riskClasses: { fetch: 'read' },
            oauthConnectionId: '',
          },
          adminCtx,
        );
        const toolId = tv.toolId as string;
        const red = { toolId, version: 1, reportRef: 'r', passed: true };
        expect(
          await codeOf(admin.recordRedteamResult({ ...red, userId: users[1] }, adminCtx)),
        ).toBe(Code.NotFound);
        await admin.recordRedteamResult({ ...red, userId: users[0] }, adminCtx);
        expect(await statusOf(users[0], toolId)).toMatchObject({
          status: 'approved',
          redteamStatus: 'passed',
        });
      });
    });
  },
);
