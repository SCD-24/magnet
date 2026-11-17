import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Agents } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx, registerAgents } from './agents.js';
import { setAgentSetupTx } from './agent-setup.js';
import { setAgentToolsTx } from './agent-tools.js';
import { getDefinitionTx } from './definitions.js';
import { handleName, startTestClient, unique } from './test-support.js';

const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [{ tool_id: 't1', version: 1, actions: ['read', 'send'] }],
};
const tools = [{ toolId: 't1', version: 1, actions: ['read', 'send'] }];
const setup = (subAgents: boolean, added = [{ toolId: 't1', actions: ['send'] }]): object => ({
  key: 'research',
  subAgents,
  added,
});

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));
let server: GrpcServer;
let agents: Client<typeof Agents>;

type Result = { changed: boolean; deployment?: { evalStatus?: string } };

beforeAll(async () => {
  const started = await startTestClient(Agents, (r) => registerAgents(r, pool));
  server = started.server;
  agents = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('setAgentSetupTx (requires DATABASE_URL)', () => {
  const user = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const mkAgent = async (): Promise<string> =>
    (
      await run((c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(spec) }),
      )
    ).id;
  const apply = (id: string, extra: object, expectedVersion = 1): Promise<Result> =>
    run((c) =>
      setAgentSetupTx(c, { userId: user, agentId: id, tools, expectedVersion, ...extra }),
    ) as Promise<Result>;
  const versions = async (id: string): Promise<number> =>
    (
      await run((c) =>
        c.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM registry.agent_definition WHERE agent_id = $1',
          [id],
        ),
      )
    ).rows[0]?.n ?? 0;
  const specOf = async (id: string, version: number): Promise<Record<string, unknown>> => {
    const def = await run((c) => getDefinitionTx(c, { userId: user, agentId: id, version }));
    return JSON.parse(new TextDecoder().decode(def.specJson as Uint8Array)) as Record<
      string,
      unknown
    >;
  };

  beforeAll(async () => {
    await run((c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
    );
  });

  it('writes exactly one version with tools and setup', async () => {
    const id = await mkAgent();
    const next = [{ toolId: 't2', version: 3, actions: ['go'] }];
    const added = [{ toolId: 't2', actions: ['go'] }];
    const res = await apply(id, { tools: next, setup: setup(true, added) });
    expect(res).toMatchObject({ changed: true, deployment: { evalStatus: 'not_required' } });
    expect(await versions(id)).toBe(2);
    expect(await specOf(id, 2)).toEqual({
      ...spec,
      tools: [{ tool_id: 't2', version: 3, actions: ['go'] }],
      setup: { key: 'research', sub_agents: true, added: [{ tool_id: 't2', actions: ['go'] }] },
    });
  });

  it('writes a version for a sub_agents-only change and is a no-op when repeated', async () => {
    const id = await mkAgent();
    expect((await apply(id, { setup: setup(true) })).changed).toBe(true);
    expect((await apply(id, { setup: setup(false) }, 2)).changed).toBe(true);
    expect(await versions(id)).toBe(3);
    const again = await apply(id, { setup: setup(false) }, 3);
    expect(again.changed).toBe(false);
    expect(again.deployment).toBeUndefined();
    expect(await versions(id)).toBe(3);
  });

  it('removes spec.setup when setup is unset', async () => {
    const id = await mkAgent();
    await apply(id, { setup: setup(false) });
    expect((await apply(id, {}, 2)).changed).toBe(true);
    expect(await specOf(id, 3)).not.toHaveProperty('setup');
  });

  it('refuses an added action outside tools and writes nothing', async () => {
    const id = await mkAgent();
    const err = await errOf(apply(id, { setup: setup(false, [{ toolId: 't1', actions: ['x'] }]) }));
    expect(err.code).toBe(Code.InvalidArgument);
    expect(await versions(id)).toBe(1);
  });

  it('fails a stale expected_version exactly as SetAgentTools does', async () => {
    const id = await mkAgent();
    const stale = await errOf(apply(id, { setup: setup(false) }, 5));
    const toolsErr = await errOf(
      run((c) => setAgentToolsTx(c, { userId: user, agentId: id, tools: [], expectedVersion: 5 })),
    );
    expect(stale).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    expect({ code: stale.code, msg: stale.rawMessage }).toEqual({
      code: toolsErr.code,
      msg: toolsErr.rawMessage,
    });
  });

  it('reports spawnDisabled from the pinned definition', async () => {
    const id = await mkAgent();
    await apply(id, { setup: setup(false) });
    const active = await agents.getAgent({ userId: user, agentId: id });
    const pinned = await agents.getAgent({ userId: user, agentId: id, definitionVersion: 1 });
    expect(active.spawnDisabled).toBe(true);
    expect(pinned.spawnDisabled).toBe(false);
  });
});
