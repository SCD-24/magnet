import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { setAgentToolsTx } from './agent-tools.js';
import { asRegistry, handleName, unique } from './test-support.js';

type Entry = { tool_id: string; version: number; actions: string[] };
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const entry = (tool_id: string, actions: string[], version = 1): Entry => ({
  tool_id,
  version,
  actions,
});
const toPut = (t: Entry): object => ({ toolId: t.tool_id, version: t.version, actions: t.actions });
const specWith = (tools: object[]): object => ({
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools,
});

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe.skipIf(!hasDb)('user and MCP tool grant sync (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const userTool = `ut_${unique().slice(-12).toLowerCase()}`;
  const mcpTool = `mcp_${unique()}_search`;
  const foreignTool = `ut_${unique().slice(-12).toLowerCase()}`;
  const ghostTool = `ut_${unique().slice(-12).toLowerCase()}`;
  const userClasses = { fetch: 'read', send: 'spend', wipe: 'write' };
  // Version 2 of userTool: fetch escalates from read to write.
  const userClassesV2 = { ...userClasses, fetch: 'write' };
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const seedTool = (
    u: string,
    id: string,
    ...versions: Record<string, string>[]
  ): Promise<unknown> =>
    run(u, async (c) => {
      await c.query('INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, $3)', [
        id,
        u,
        id.startsWith('mcp_') ? 'mcp' : 'http',
      ]);
      for (const [i, classes] of versions.entries()) {
        await c.query(
          `INSERT INTO tools.tool_version
             (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status)
           VALUES ($1, $2, $3, '{}', $4, 'passed', 'passed', 'approved')`,
          [id, i + 1, u, classes],
        );
      }
    });
  // Create and deploy run as registry_service with app.user_id set, as in production.
  const create = async (tools: Entry[]): Promise<string> =>
    (
      await asRegistry(pool, user, (c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(specWith(tools)) }),
      )
    ).id;
  const setTools = (agentId: string, tools: Entry[], expectedVersion: number): Promise<unknown> =>
    asRegistry(pool, user, (c) =>
      setAgentToolsTx(c, {
        userId: user,
        agentId,
        tools: tools.map(toPut),
        expectedVersion,
        acknowledge: true,
      }),
    );
  const grants = async (agentId: string): Promise<string[]> =>
    (
      await run(user, (c) =>
        c.query<{ tool_id: string }>(
          'SELECT tool_id FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
          [agentId],
        ),
      )
    ).rows.map((r) => r.tool_id);
  const rules = async (agentId: string): Promise<string[]> =>
    (
      await run(user, (c) =>
        c.query<{ rule: string }>(
          `SELECT (conditions->>'tool_ref') || ' ' || mode || ' ' || always_ask AS rule
             FROM policy.policy_rule WHERE scope = 'agent' AND scope_ref = $1 ORDER BY 1`,
          [agentId],
        ),
      )
    ).rows.map((r) => r.rule);

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    await seedTool(user, userTool, userClasses, userClassesV2);
    await seedTool(user, mcpTool, { search: 'read' });
    await seedTool(other, foreignTool, userClasses);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('grants a user tool and asks by default for every non-read action only', async () => {
    const id = await create([entry(userTool, ['fetch', 'send', 'wipe'])]);
    expect(await grants(id)).toEqual([userTool]);
    expect(await rules(id)).toEqual([`${userTool}@*:send ask true`, `${userTool}@*:wipe ask true`]);
    const mode = await run(user, (c) =>
      c.query('SELECT mode FROM policy."grant" WHERE agent_id = $1', [id]),
    );
    expect(mode.rows).toEqual([{ mode: 'allow' }]);
  });

  it('grants an MCP tool and seeds no rule when every action is read', async () => {
    const id = await create([entry(mcpTool, ['search'])]);
    expect(await grants(id)).toEqual([mcpTool]);
    expect(await rules(id)).toEqual([]);
  });

  it('treats an unknown version or action risk as not read', async () => {
    const id = await create([entry(userTool, ['fetch', 'unlisted'], 7)]);
    expect(await rules(id)).toEqual([
      `${userTool}@*:fetch ask true`,
      `${userTool}@*:unlisted ask true`,
    ]);
  });

  it('adds a tool on deploy, removes its grant and rules when it leaves, and writes no NULL id', async () => {
    const id = await create([]);
    await setTools(id, [entry(userTool, ['fetch', 'send']), entry(mcpTool, ['search'])], 1);
    expect(await grants(id)).toEqual([mcpTool, userTool].sort());
    expect(await rules(id)).toEqual([`${userTool}@*:send ask true`]);
    await setTools(id, [entry(mcpTool, ['search'])], 2);
    expect(await grants(id)).toEqual([mcpTool]);
    expect(await rules(id)).toEqual([]);
    await setTools(id, [], 3);
    expect(await grants(id)).toEqual([]);
    const nulls = await run(user, (c) =>
      c.query('SELECT 1 FROM policy."grant" WHERE agent_id = $1 AND tool_id IS NULL', [id]),
    );
    expect(nulls.rows).toEqual([]);
  });

  it('keeps a rule the user deleted or changed to deny across a redeploy', async () => {
    const id = await create([entry(userTool, ['send', 'wipe'])]);
    await run(user, async (c) => {
      await c.query(
        `DELETE FROM policy.policy_rule WHERE scope_ref = $1 AND conditions->>'tool_ref' = $2`,
        [id, `${userTool}@*:send`],
      );
      await c.query(
        `UPDATE policy.policy_rule SET mode = 'deny', always_ask = false
          WHERE scope_ref = $1 AND conditions->>'tool_ref' = $2`,
        [id, `${userTool}@*:wipe`],
      );
    });
    await setTools(id, [entry(userTool, ['send', 'wipe']), entry(mcpTool, ['search'])], 1);
    expect(await rules(id)).toEqual([`${userTool}@*:wipe deny false`]);
    expect(await grants(id)).toEqual([mcpTool, userTool].sort());
  });

  const allow = (agentId: string, action: string): Promise<unknown> =>
    run(user, (c) =>
      c.query(
        `DELETE FROM policy.policy_rule WHERE scope_ref = $1 AND conditions->>'tool_ref' = $2`,
        [agentId, `${userTool}@*:${action}`],
      ),
    );

  it('asks for an action newly added on redeploy and keeps an allowed one allowed', async () => {
    const id = await create([entry(userTool, ['fetch', 'send'])]);
    await allow(id, 'send');
    await setTools(id, [entry(userTool, ['fetch', 'send', 'wipe'])], 1);
    expect(await rules(id)).toEqual([`${userTool}@*:wipe ask true`]);
    await setTools(id, [entry(userTool, ['fetch', 'send', 'wipe']), entry(mcpTool, ['search'])], 2);
    expect(await rules(id)).toEqual([`${userTool}@*:wipe ask true`]);
  });

  it('asks for an action whose risk escalates from read on a version bump', async () => {
    const id = await create([entry(userTool, ['fetch', 'send'])]);
    await allow(id, 'send');
    await setTools(id, [entry(userTool, ['fetch', 'send'], 2)], 1);
    expect(await rules(id)).toEqual([`${userTool}@*:fetch ask true`]);
  });

  it('skips a tool with no visible catalogue row without error', async () => {
    const id = await create([entry(foreignTool, ['send']), entry(ghostTool, ['send'])]);
    expect(await grants(id)).toEqual([]);
    expect(await rules(id)).toEqual([]);
    await setTools(id, [], 1);
    expect(await grants(id)).toEqual([]);
  });
});
