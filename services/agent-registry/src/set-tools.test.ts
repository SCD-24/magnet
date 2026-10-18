import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { createAgentTx, getAgentTx } from './agents.js';
import { setAgentToolsTx } from './agent-tools.js';
import { getDefinitionTx } from './definitions.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const MAX_TOOLS = 20;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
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
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;
const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));

describe('SetAgentTools caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.setAgentTools).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    const ctx = {
      values: createContextValues().set(peerSpiffeId, spiffeId('agent-runtime')),
    } as HandlerContext;
    const call = Promise.resolve().then(() => handlers.setAgentTools({} as never, ctx));
    expect(await codeOf(call)).toBe(Code.PermissionDenied);
  });
});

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

  it('refuses a risky change with eval_required and rolls back', async () => {
    const id = await mkAgent();
    const err = await errOf(setTools(id, [grant('t1', ['read'])]));
    expect(err).toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'eval_required' });
    await expectUntouched(id);
  });

  it('deploys an acknowledged change replacing only spec.tools', async () => {
    const id = await mkAgent();
    const res = await setTools(id, [grant('t3', ['a', 'b'], 2)], { acknowledge: true });
    expect(res.changed).toBe(true);
    expect(res.deployment?.evalStatus).toBe('acknowledged_unevaluated');
    expect(await activeVersion(id)).toBe(2);
    expect(await specOf(id, 2)).toEqual({
      ...spec,
      tools: [{ tool_id: 't3', version: 2, actions: ['a', 'b'] }],
    });
    expect((await specOf(id, 1)).tools).toEqual(spec.tools);
  });

  it('clears every tool with an empty list when acknowledged', async () => {
    const id = await mkAgent();
    const res = await setTools(id, [], { acknowledge: true });
    expect(res.changed).toBe(true);
    expect((await specOf(id, 2)).tools).toEqual([]);
  });

  it('still refuses an acknowledged change with a failed eval', async () => {
    const id = await mkAgent();
    await run(user, (c) =>
      c.query(
        'INSERT INTO registry.definition_eval (agent_id, version, owner_id, passed) VALUES ($1, 2, $2, false)',
        [id, user],
      ),
    );
    const err = await errOf(setTools(id, [grant('t3', ['a'])], { acknowledge: true }));
    expect(err).toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'eval_failed' });
    await expectUntouched(id);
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

  it('enforces the 20 tool and 20 action limits', async () => {
    const id = await mkAgent();
    const many = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => grant(`x${i}`, ['a']));
    const actions = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => `a${i}`);
    expect(await codeOf(setTools(id, many, { acknowledge: true }))).toBe(Code.InvalidArgument);
    expect(await codeOf(setTools(id, [grant('t1', actions)], { acknowledge: true }))).toBe(
      Code.InvalidArgument,
    );
    const atLimit = Array.from({ length: MAX_TOOLS }, (_, i) =>
      grant(`x${i}`, actions.slice(0, MAX_TOOLS)),
    );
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
});
