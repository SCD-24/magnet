import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { AGENT_TOOL_ACTIONS_MAX, AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx, getAgentTx } from './agents.js';
import { setAgentSetupTx } from './agent-setup.js';
import { setAgentToolsTx } from './agent-tools.js';
import { getDefinitionTx } from './definitions.js';
import { codeOf, handleName, unique } from './test-support.js';

const MAX_TOOLS = 20;
const MAX_ACTIONS = AGENT_TOOLS_MAX_ACTIONS;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const grant = (toolId: string, actions: string[], version = 1): object => ({
  toolId,
  version,
  actions,
});
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [
    { tool_id: 't1', version: 1, actions: ['read', 'send'] },
    { tool_id: 't2', version: 1, actions: ['go'] },
  ],
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));

type Result = {
  changed: boolean;
  definition?: { version: number };
  deployment?: { evalStatus?: string };
};

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('setAgentToolsTx (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mkAgent = async (s: object = spec): Promise<string> =>
    (
      await run(user, (c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(s) }),
      )
    ).id;
  const setTools = (id: string, tools: object[], extra: object = {}, u = user): Promise<Result> =>
    run(u, (c) =>
      setAgentToolsTx(c, { userId: u, agentId: id, tools, expectedVersion: 1, ...extra }),
    ) as Promise<Result>;
  const maxVersion = async (id: string): Promise<number> =>
    (
      await run(user, (c) =>
        c.query<{ v: number }>(
          'SELECT max(version)::int AS v FROM registry.agent_definition WHERE agent_id = $1',
          [id],
        ),
      )
    ).rows[0]?.v ?? 0;
  const activeVersion = async (id: string): Promise<number | undefined> =>
    (await run(user, (c) => getAgentTx(c, { userId: user, agentId: id }))).activeDefinitionVersion;
  const specOf = async (id: string, version: number): Promise<Record<string, unknown>> => {
    const def = await run(user, (c) => getDefinitionTx(c, { userId: user, agentId: id, version }));
    return JSON.parse(new TextDecoder().decode(def.specJson as Uint8Array)) as Record<
      string,
      unknown
    >;
  };

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  const expectUntouched = async (id: string): Promise<void> => {
    expect(await maxVersion(id)).toBe(1);
    expect(await activeVersion(id)).toBe(1);
  };

  it('deploys a changed set replacing only spec.tools as not_required', async () => {
    const id = await mkAgent();
    const res = await setTools(id, [grant('t3', ['a', 'b'], 2)]);
    expect(res.changed).toBe(true);
    expect(res.deployment?.evalStatus).toBe('not_required');
    expect(await activeVersion(id)).toBe(2);
    expect(await specOf(id, 2)).toEqual({
      ...spec,
      tools: [{ tool_id: 't3', version: 2, actions: ['a', 'b'] }],
    });
    expect((await specOf(id, 1)).tools).toEqual(spec.tools);
  });

  it('clears every tool with an empty list', async () => {
    const id = await mkAgent();
    const res = await setTools(id, []);
    expect(res.changed).toBe(true);
    expect((await specOf(id, 2)).tools).toEqual([]);
  });

  it('is a no-op for the same set in any order', async () => {
    const id = await mkAgent();
    const res = await setTools(id, [grant('t2', ['go']), grant('t1', ['send', 'read'])]);
    expect(res.changed).toBe(false);
    expect(res.deployment).toBeUndefined();
    await expectUntouched(id);
  });

  it('rejects duplicate tool ids, bad versions and empty actions', async () => {
    const id = await mkAgent();
    const bad = [
      [grant('t1', ['a']), grant('t1', ['b'], 2)],
      [grant('t1', ['a'], 0)],
      [grant('t1', [])],
    ];
    for (const tools of bad) {
      expect(await codeOf(setTools(id, tools, { acknowledge: true }))).toBe(Code.InvalidArgument);
    }
    await expectUntouched(id);
  });

  it('enforces the 20 tool and 32 action limits', async () => {
    const id = await mkAgent();
    const many = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => grant(`x${i}`, ['a']));
    const actions = Array.from({ length: MAX_ACTIONS + 1 }, (_, i) => `a${i}`);
    expect(await codeOf(setTools(id, many, { acknowledge: true }))).toBe(Code.InvalidArgument);
    expect(await codeOf(setTools(id, [grant('t1', actions)], { acknowledge: true }))).toBe(
      Code.InvalidArgument,
    );
    // 20 grants holding exactly the agent's budget: 3 at 32 actions, 7 at 2 and 10 at 1.
    const sizes = [...Array(3).fill(MAX_ACTIONS), ...Array(7).fill(2), ...Array(10).fill(1)];
    const atLimit = sizes.map((n: number, i) => grant(`x${i}`, actions.slice(0, n)));
    expect(atLimit).toHaveLength(MAX_TOOLS);
    expect(sizes.reduce((a: number, b: number) => a + b)).toBe(AGENT_TOOL_ACTIONS_MAX);
    const overBudget = [...atLimit.slice(0, -1), grant(`x${MAX_TOOLS - 1}`, ['a0', 'a1'])];
    const err = await errOf(setTools(id, overBudget, { acknowledge: true }));
    expect(err).toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: 'an agent can hold at most 120 tool actions; this change would give it 121',
    });
    await expectUntouched(id);
    expect((await setTools(id, atLimit, { acknowledge: true })).changed).toBe(true);
  });

  it('rejects a stale expected version with Aborted version_conflict', async () => {
    const id = await mkAgent();
    const err = await errOf(setTools(id, [grant('t3', ['a'])], { expectedVersion: 5 }));
    expect(err).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
  });

  it("does not let another user change or see an agent's tools", async () => {
    const id = await mkAgent();
    const err = await errOf(setTools(id, [grant('t3', ['a'])], { acknowledge: true }, other));
    expect(err.code).toBe(Code.NotFound);
    await expectUntouched(id);
  });

  it('forgets a setup-added action the user removes, so a later grant survives setup removal', async () => {
    const id = await mkAgent();
    const withWrite = [grant('t1', ['read', 'send', 'write']), grant('t2', ['go'])];
    const setup = {
      key: 'research',
      subAgents: true,
      added: [{ toolId: 't1', actions: ['write'] }],
    };
    const applySetup = (
      tools: object[],
      extra: object,
      expectedVersion: number,
    ): Promise<unknown> =>
      run(user, (c) =>
        setAgentSetupTx(c, { userId: user, agentId: id, tools, expectedVersion, ...extra }),
      );
    await applySetup(withWrite, { setup }, 1);
    expect((await specOf(id, 2)).setup).toMatchObject({
      added: [{ tool_id: 't1', actions: ['write'] }],
    });
    const removed = await setTools(id, [grant('t1', ['read', 'send']), grant('t2', ['go'])], {
      expectedVersion: 2,
    });
    expect(removed.changed).toBe(true);
    expect((await specOf(id, 3)).setup).toEqual({ key: 'research', sub_agents: true, added: [] });
    expect((await setTools(id, withWrite, { expectedVersion: 3 })).changed).toBe(true);
    expect((await specOf(id, 4)).setup).toEqual({ key: 'research', sub_agents: true, added: [] });
    await applySetup(withWrite, {}, 4);
    const after = await specOf(id, 5);
    expect(after.setup).toBeUndefined();
    expect(after.tools).toEqual((await specOf(id, 4)).tools);
  });
});
