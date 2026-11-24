import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  FILES,
  WEB_FETCH,
  grantHelpers,
  specWith,
  unique,
} from './first-party-grants-db-harness.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const check = (file: string): string =>
  readFileSync(new URL(`../../../db/checks/${file}`, import.meta.url), 'utf8');
const TOOL_ACTIONS = check('stored-tool-actions.sql');
const FIRST_PARTY_ACTIONS = check('stored-first-party-actions.sql');

/**
 * #861: the audit of stored allowlist entries for user and MCP tools, and that the first-party
 * audit of #841 leaves them alone. As in first-party-actions-audit.db.test.ts, the queries run as
 * the owner of the agents under test (row-level security applies), which checks the SQL itself,
 * not what a real database holds.
 */
describe.skipIf(!hasDb)('stored user and MCP tool actions audit (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const { run, create } = grantHelpers(pool, user);
  // Ids as tool-mcp-registry makes them: a ULID for a user tool, mcp_<server>_<name> for MCP.
  const userTool = unique();
  const mcpServer = unique();
  const mcpTool = `mcp_${mcpServer}_search`;
  const foreignTool = unique();
  const ghostTool = unique();

  const seedTool = async (
    owner: string,
    id: string,
    classes: Record<string, string>,
  ): Promise<void> => {
    await run(owner, async (c) => {
      const mcp = id.startsWith('mcp_');
      if (mcp) {
        await c.query('INSERT INTO tools.mcp_server (id, owner_id, url) VALUES ($1, $2, $3)', [
          mcpServer,
          owner,
          'https://mcp.example.test',
        ]);
      }
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind, mcp_server_id) VALUES ($1, $2, $3, $4)',
        [id, owner, mcp ? 'mcp' : 'http', mcp ? mcpServer : null],
      );
      await c.query(
        `INSERT INTO tools.tool_version
           (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status)
         VALUES ($1, 1, $2, '{}', $3, 'passed', 'not_required')`,
        [id, owner, classes],
      );
    });
  };
  /** Stores a version the way an older release did, bypassing the registry's checks. */
  const storeVersion = async (agentId: string, version: number, tools: object[]): Promise<void> => {
    await run(user, (c) =>
      c.query(
        `INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
         VALUES ($1, $2, $3, now(), $4, false)`,
        [agentId, version, JSON.stringify(specWith(tools)), user],
      ),
    );
  };
  const audit = async (sql: string, agentId: string): Promise<Record<string, unknown>[]> =>
    (await run(user, (c) => c.query(sql))).rows.filter((r) => r['agent_id'] === agentId);

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    await seedTool(user, userTool, { fetch: 'read', send: 'write-reversible' });
    await seedTool(user, mcpTool, { call: 'read' });
    await seedTool(other, foreignTool, { fetch: 'read' });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('lists nothing for an agent whose user and MCP entries name existing actions', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await storeVersion(id, 2, [
      WEB_FETCH,
      { tool_id: userTool, version: 1, actions: ['fetch', 'send'] },
      { tool_id: mcpTool, version: 1, actions: ['call'] },
    ]);
    expect(await audit(TOOL_ACTIONS, id)).toEqual([]);
  });

  it('classifies an unknown action, version and tool, active or not', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await storeVersion(id, 2, [
      { tool_id: userTool, version: 1, actions: ['fetch', 'gone'] },
      { tool_id: mcpTool, version: 7, actions: ['call'] },
      { tool_id: ghostTool, version: 1, actions: ['go'] },
    ]);
    await run(user, (c) =>
      c.query('UPDATE registry.agent SET active_definition_version = 2 WHERE id = $1', [id]),
    );
    const row = (tool: string, version: string, action: string, problem: string) => ({
      agent_id: id,
      version: 2,
      active: true,
      tool_id: tool,
      tool_version: version,
      action,
      problem,
    });
    expect(await audit(TOOL_ACTIONS, id)).toEqual(
      [
        row(userTool, '1', 'gone', 'unknown_action'),
        row(mcpTool, '7', 'call', 'unknown_version'),
        row(ghostTool, '1', 'go', 'unknown_tool'),
      ].sort((a, b) => a.tool_id.localeCompare(b.tool_id)),
    );
  });

  it("lists another user's tool (unknown_tool under RLS, foreign_tool for an RLS-bypassing role)", async () => {
    const id = await create([WEB_FETCH, FILES]);
    await storeVersion(id, 2, [{ tool_id: foreignTool, version: 1, actions: ['fetch'] }]);
    const rows = await audit(TOOL_ACTIONS, id);
    expect(rows.map((r) => [r['tool_id'], r['action']])).toEqual([[foreignTool, 'fetch']]);
    expect(['unknown_tool', 'foreign_tool']).toContain(rows[0]?.['problem']);
  });

  it('leaves first-party entries to the first-party audit, and that one leaves user and MCP tools alone', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await storeVersion(id, 2, [
      { tool_id: 'files', version: 1, actions: ['readfile'] },
      { tool_id: userTool, version: 1, actions: ['readfile'] },
      { tool_id: mcpTool, version: 1, actions: ['readfile'] },
    ]);
    // A user or MCP action named like a removed first-party one is that tool's own name: the
    // grant and the tool_ref scope it by tool id, so only its own tool version decides.
    expect((await audit(TOOL_ACTIONS, id)).map((r) => [r['tool_id'], r['problem']])).toEqual(
      [
        [userTool, 'unknown_action'],
        [mcpTool, 'unknown_action'],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    expect((await audit(FIRST_PARTY_ACTIONS, id)).map((r) => r['tool_id'])).toEqual(['files']);
  });

  it('ignores a malformed entry', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await storeVersion(id, 2, [
      { tool_id: userTool, version: 1, actions: 'gone' },
      { tool_id: userTool, version: 1 },
      { version: 1, actions: ['gone'] },
      { tool_id: userTool, version: 1, actions: [null] },
    ]);
    expect(await audit(TOOL_ACTIONS, id)).toEqual([]);
  });
});
