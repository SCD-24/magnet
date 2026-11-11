import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { ToolPermissionLevel as Level } from '@magnet/guard-proto';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { asRegistry as registryTx, codeOf, handleName, unique } from './test-support.js';
import { getToolPermissionsTx, setToolPermissionsTx } from './tool-permissions.js';

type Entry = { tool_id: string; version: number; actions: string[] };
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const FILES: Entry = { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] };
const WEB_FETCH: Entry = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
const ROUTINES: Entry = {
  tool_id: 'routines',
  version: 1,
  actions: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
};

const COMPUTER: Entry = {
  tool_id: 'computer',
  version: 1,
  actions: [
    'exec',
    'start_program',
    'list_programs',
    'program_logs',
    'stop_program',
    'keep_program_awake',
  ],
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe.skipIf(!hasDb)('Get/SetToolPermissions (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const userTool = `ut_${unique().slice(-12).toLowerCase()}`;
  const offList = `ut_${unique().slice(-12).toLowerCase()}`;
  // Shape of tool-mcp-registry's mcpToolId: mcp_<server ULID>_<sanitized name>.
  const mcpTool = `mcp_${unique()}_send_mail`;
  const foreignTool = `ut_${unique().slice(-12).toLowerCase()}`;
  const custom: Entry = { tool_id: userTool, version: 1, actions: ['fetch', 'send'] };
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  // The production role: the handler's and the create path's statements run under
  // registry_service, so the 0056/0064 RLS policies and column grants are exercised.
  const asRegistry = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    registryTx(pool, u, fn);
  const create = async (tools: Entry[]): Promise<string> =>
    (
      await asRegistry(user, (c) =>
        createAgentTx(c, {
          userId: user,
          handle: handleName(),
          specJson: bytes({
            name: 'a',
            instructions: 'x',
            model: { provider: 'anthropic', id: 'm1' },
            tools,
          }),
        }),
      )
    ).id;
  const get = (agentId: string, toolId: string, u = user) =>
    asRegistry(u, (c) => getToolPermissionsTx(c, { userId: u, agentId, toolId }));
  const set = (
    agentId: string,
    toolId: string,
    actions: { action: string; level: number }[],
    u = user,
  ) => asRegistry(u, (c) => setToolPermissionsTx(c, { userId: u, agentId, toolId, actions }));
  const levels = async (agentId: string, toolId: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      ((await get(agentId, toolId)).actions ?? []).map((a) => [a.action, a.level]),
    );
  const ruleModes = async (agentId: string, ref: string): Promise<string[]> =>
    (
      await run(user, (c) =>
        c.query<{ mode: string }>(
          `SELECT mode FROM policy.policy_rule WHERE scope_ref = $1 AND conditions->>'tool_ref' = $2`,
          [agentId, ref],
        ),
      )
    ).rows.map((r) => r.mode);

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    const seeds: [string, string][] = [
      [user, userTool],
      [user, offList],
      [user, mcpTool],
      [other, foreignTool],
    ];
    for (const [owner, id] of seeds) {
      await run(owner, async (c) => {
        await c.query('INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, $3)', [
          id,
          owner,
          id.startsWith('mcp_') ? 'mcp' : 'http',
        ]);
        await c.query(
          `INSERT INTO tools.tool_version
             (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status)
           VALUES ($1, 1, $2, '{}', $3, 'passed', 'passed', 'approved')`,
          [id, owner, { fetch: 'read', send: 'spend' }],
        );
      });
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('reports the defaults: write-class actions ask, read actions allow, with risk classes', async () => {
    const id = await create([custom]);
    const res = await get(id, userTool);
    expect(res.toolId).toBe(userTool);
    expect(res.actions).toEqual([
      { action: 'fetch', level: Level.ALLOW, riskClass: 'read' },
      { action: 'send', level: Level.ASK, riskClass: 'spend' },
    ]);
  });

  it('round-trips ask -> allow -> deny -> ask and leaves other actions alone', async () => {
    const id = await create([custom]);
    const ref = `${userTool}@*:send`;
    const step = async (level: number, modes: string[], expected: number): Promise<void> => {
      const res = await set(id, userTool, [{ action: 'send', level }]);
      expect(res.actions?.find((a) => a.action === 'send')?.level).toBe(expected);
      expect(await ruleModes(id, ref)).toEqual(modes);
      expect(await levels(id, userTool)).toEqual({ fetch: Level.ALLOW, send: expected });
    };
    await step(Level.ALLOW, [], Level.ALLOW);
    await step(Level.DENY, ['deny'], Level.DENY);
    await step(Level.ASK, ['ask'], Level.ASK);
    await step(Level.ASK, ['ask'], Level.ASK);
  });

  it('rejects an unknown action and an unspecified level with InvalidArgument', async () => {
    const id = await create([custom]);
    expect(await codeOf(set(id, userTool, [{ action: 'nope', level: Level.ASK }]))).toBe(
      Code.InvalidArgument,
    );
    expect(await codeOf(set(id, userTool, [{ action: 'send', level: Level.UNSPECIFIED }]))).toBe(
      Code.InvalidArgument,
    );
    expect(await levels(id, userTool)).toEqual({ fetch: Level.ALLOW, send: Level.ASK });
  });

  it('reads and changes the levels of an MCP tool', async () => {
    const id = await create([{ tool_id: mcpTool, version: 1, actions: ['fetch', 'send'] }]);
    expect(await levels(id, mcpTool)).toEqual({ fetch: Level.ALLOW, send: Level.ASK });
    await set(id, mcpTool, [
      { action: 'send', level: Level.ALLOW },
      { action: 'fetch', level: Level.DENY },
    ]);
    expect(await levels(id, mcpTool)).toEqual({ fetch: Level.DENY, send: Level.ALLOW });
    expect(await ruleModes(id, `${mcpTool}@*:fetch`)).toEqual(['deny']);
  });

  it('rejects an action that cannot form a tool_ref with InvalidArgument', async () => {
    const id = await create([{ tool_id: userTool, version: 1, actions: ['send', 'a:b'] }]);
    expect(await codeOf(set(id, userTool, [{ action: 'a:b', level: Level.ASK }]))).toBe(
      Code.InvalidArgument,
    );
  });

  it('returns NotFound for Get and Set on an allowlisted tool with no visible catalogue row', async () => {
    const ghost = `ut_${unique().slice(-12).toLowerCase()}`;
    const id = await create([
      { tool_id: foreignTool, version: 1, actions: ['send'] },
      { tool_id: ghost, version: 1, actions: ['send'] },
    ]);
    for (const tool of [foreignTool, ghost]) {
      expect(await codeOf(get(id, tool)), tool).toBe(Code.NotFound);
      expect(await codeOf(set(id, tool, [{ action: 'send', level: Level.ASK }])), tool).toBe(
        Code.NotFound,
      );
    }
  });

  it("returns NotFound for a tool off the allowlist, an unknown agent and another user's agent", async () => {
    const id = await create([custom]);
    expect(await codeOf(get(id, offList))).toBe(Code.NotFound);
    expect(await codeOf(set(id, offList, [{ action: 'send', level: Level.ASK }]))).toBe(
      Code.NotFound,
    );
    expect(await codeOf(get(unique(), userTool))).toBe(Code.NotFound);
    expect(await codeOf(get(id, userTool, other))).toBe(Code.NotFound);
    expect(await codeOf(set(id, userTool, [{ action: 'send', level: Level.DENY }], other))).toBe(
      Code.NotFound,
    );
  });

  it('toggles the first-party files delete rule between ask and allow', async () => {
    const id = await create([FILES, WEB_FETCH]);
    expect((await levels(id, 'files')).delete).toBe(Level.ASK);
    expect((await get(id, 'files')).actions?.find((a) => a.action === 'delete')?.riskClass).toBe(
      'write-irreversible',
    );
    await set(id, 'files', [{ action: 'delete', level: Level.ALLOW }]);
    expect(await ruleModes(id, 'files@*:delete')).toEqual([]);
    expect((await levels(id, 'files')).delete).toBe(Level.ALLOW);
    await set(id, 'files', [{ action: 'delete', level: Level.ASK }]);
    expect(await ruleModes(id, 'files@*:delete')).toEqual(['ask']);
    expect(await levels(id, 'files')).toMatchObject({ delete: Level.ASK, write: Level.ALLOW });
  });

  it('toggles the first-party routines delete rule between ask and allow', async () => {
    const id = await create([ROUTINES, WEB_FETCH]);
    expect((await levels(id, 'routines')).delete).toBe(Level.ASK);
    expect((await get(id, 'routines')).actions?.find((a) => a.action === 'delete')?.riskClass).toBe(
      'write-irreversible',
    );
    await set(id, 'routines', [{ action: 'delete', level: Level.ALLOW }]);
    expect(await ruleModes(id, 'routines@*:delete')).toEqual([]);
    expect((await levels(id, 'routines')).delete).toBe(Level.ALLOW);
    await set(id, 'routines', [{ action: 'delete', level: Level.ASK }]);
    expect(await ruleModes(id, 'routines@*:delete')).toEqual(['ask']);
    expect(await levels(id, 'routines')).toMatchObject({ delete: Level.ASK, create: Level.ALLOW });
  });

  it('toggles the first-party computer start_program rule between ask and allow', async () => {
    const id = await create([COMPUTER]);
    expect((await levels(id, 'computer')).start_program).toBe(Level.ASK);
    expect(
      (await get(id, 'computer')).actions?.find((a) => a.action === 'start_program')?.riskClass,
    ).toBe('write-irreversible');
    await set(id, 'computer', [{ action: 'start_program', level: Level.ALLOW }]);
    expect(await ruleModes(id, 'computer@*:start_program')).toEqual([]);
    await set(id, 'computer', [{ action: 'start_program', level: Level.ASK }]);
    expect(await ruleModes(id, 'computer@*:start_program')).toEqual(['ask']);
    expect(await levels(id, 'computer')).toMatchObject({
      exec: Level.ALLOW,
      stop_program: Level.ALLOW,
      keep_program_awake: Level.ALLOW,
    });
  });

  it('keeps one files delete rule when concurrent Sets ask for it', async () => {
    const id = await create([FILES]);
    await set(id, 'files', [{ action: 'delete', level: Level.ALLOW }]);
    const ask = [{ action: 'delete', level: Level.ASK }];
    await Promise.all(Array.from({ length: 4 }, () => set(id, 'files', ask)));
    expect(await ruleModes(id, 'files@*:delete')).toEqual(['ask']);
  });

  it('refuses every other first-party change with FailedPrecondition', async () => {
    const id = await create([FILES, WEB_FETCH, ROUTINES, COMPUTER]);
    const refused: [string, string, number][] = [
      ['files', 'delete', Level.DENY],
      ['files', 'write', Level.ASK],
      ['web_fetch', 'fetch', Level.ASK],
      ['routines', 'delete', Level.DENY],
      ['routines', 'create', Level.ASK],
    ];
    refused.push(['computer', 'exec', Level.ASK], ['computer', 'start_program', Level.DENY]);
    for (const [tool, action, level] of refused) {
      expect(await codeOf(set(id, tool, [{ action, level }])), `${tool}.${action}`).toBe(
        Code.FailedPrecondition,
      );
    }
    expect((await levels(id, 'files')).delete).toBe(Level.ASK);
  });
});
