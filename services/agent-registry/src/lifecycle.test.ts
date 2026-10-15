import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { createAgentTx, getAgentTx, listAgentsTx, renameHandleTx } from './agents.js';
import {
  createDefinitionVersionTx,
  deployDefinitionTx,
  getDefinitionTx,
  recordEvalResultTx,
  rollbackDeploymentTx,
} from './definitions.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('AgentAdmin handlers', () => {
  it('exposes exactly the documented RPCs', () => {
    const handlers = createAdminHandlers(pool);
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(ALLOWED_CALLERS).sort());
  });
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
// agent_definition rows are immutable (no DELETE), so rows are left in place; IDs are random per run.
describe.skipIf(!hasDb)('agent lifecycle (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mkAgent = async (): Promise<string> =>
    (
      await run(user, (c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(spec) }),
      )
    ).id;
  const req = (agentId: string, extra: object = {}): object => ({
    userId: user,
    agentId,
    ...extra,
  });
  const newVersion = (agentId: string, s: object): Promise<{ version: number }> =>
    run(user, (c) =>
      createDefinitionVersionTx(c, req(agentId, { specJson: bytes(s) })),
    ) as Promise<{ version: number }>;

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

  it('creates an agent with version 1 and lists/gets it', async () => {
    const id = await mkAgent();
    const got = await run(user, (c) => getAgentTx(c, req(id)));
    expect(got).toMatchObject({ id, ownerId: user, activeDefinitionVersion: 1 });
    const active = await run(user, (c) => getDefinitionTx(c, req(id, { version: 0 })));
    expect(active).toMatchObject({ version: 1 });
    const list = await run(user, (c) =>
      listAgentsTx(c, { userId: user, pageSize: 1, pageToken: '' }),
    );
    expect(list.agents).toHaveLength(1);
    const def = await run(user, (c) => getDefinitionTx(c, req(id, { version: 1 })));
    expect(def).toMatchObject({ version: 1, risky: false });
  });

  it('rejects creating an agent for an unknown user', async () => {
    const ghost = unique();
    const err = await run(ghost, (c) =>
      createAgentTx(c, { userId: ghost, handle: handleName(), specJson: bytes(spec) }),
    ).catch((e: unknown) => e);
    expect(ConnectError.from(err)).toMatchObject({
      code: Code.FailedPrecondition,
      rawMessage: 'user_unknown',
    });
  });

  it('computes risk against the active version, not the latest', async () => {
    const id = await mkAgent();
    const m = (mid: string): object => ({ ...spec, model: { provider: 'anthropic', id: mid } });
    expect(await newVersion(id, m('m2'))).toMatchObject({ version: 2, risky: true });
    expect(await newVersion(id, m('m1'))).toMatchObject({ version: 3, risky: false });
  });

  it('hides agents from other users', async () => {
    const id = await mkAgent();
    const err = await run(other, (c) => getAgentTx(c, { userId: other, agentId: id })).catch(
      (e: unknown) => e,
    );
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
  });

  it('rejects a duplicate handle and renames with a redirect', async () => {
    const id = await mkAgent();
    const handle = (await run(user, (c) => getAgentTx(c, req(id)))).handle as string;
    const dup = await run(user, (c) =>
      createAgentTx(c, { userId: user, handle: handle.toUpperCase(), specJson: bytes(spec) }),
    ).catch((e: unknown) => e);
    expect(ConnectError.from(dup).code).toBe(Code.AlreadyExists);
    const renamed = await run(user, (c) => renameHandleTx(c, req(id, { newHandle: handleName() })));
    expect(renamed.handle).not.toBe(handle);
  });

  it('gates risky deploys on eval or acknowledgement; failed eval always blocks', async () => {
    const id = await mkAgent();
    const deploy = (version: number, ack = false): Promise<unknown> =>
      run(user, (c) => deployDefinitionTx(c, req(id, { version, acknowledgeUnevaluated: ack })));
    expect(await deploy(1)).toMatchObject({ kind: 'deploy', evalStatus: 'not_required' });
    const v2 = await newVersion(id, { ...spec, instructions: 'changed' });
    expect(await deploy(v2.version)).toMatchObject({ evalStatus: 'not_required' });
    const v3 = await newVersion(id, { ...spec, model: { provider: 'anthropic', id: 'm2' } });
    const blocked = await deploy(v3.version).catch((e: unknown) => e);
    expect(ConnectError.from(blocked)).toMatchObject({ rawMessage: 'eval_required' });
    expect(await deploy(v3.version, true)).toMatchObject({
      evalStatus: 'acknowledged_unevaluated',
    });
    const v4 = await newVersion(id, { ...spec, model: { provider: 'anthropic', id: 'm3' } });
    await run(user, (c) =>
      recordEvalResultTx(c, req(id, { version: v4.version, passed: false, reportRef: 'r' })),
    );
    const failed = await deploy(v4.version, true).catch((e: unknown) => e);
    expect(ConnectError.from(failed)).toMatchObject({ rawMessage: 'eval_failed' });
    await run(user, (c) =>
      recordEvalResultTx(c, req(id, { version: v4.version, passed: true, reportRef: '' })),
    );
    expect(await deploy(v4.version)).toMatchObject({ evalStatus: 'passed' });
  });

  it('deploying the active version is a no-op and rollback re-pins the previous one', async () => {
    const id = await mkAgent();
    const deploy = (version: number): Promise<{ id: string }> =>
      run(user, (c) =>
        deployDefinitionTx(c, req(id, { version, acknowledgeUnevaluated: false })),
      ) as Promise<{ id: string }>;
    const first = await deploy(1);
    const v2 = await newVersion(id, { ...spec, instructions: 'two' });
    const second = await deploy(v2.version);
    expect((await deploy(v2.version)).id).toBe(second.id);
    expect(second.id).not.toBe(first.id);
    const back = await run(user, (c) => rollbackDeploymentTx(c, req(id)));
    expect(back).toMatchObject({ kind: 'rollback', version: 1, previousVersion: 2 });
    const agent = await run(user, (c) => getAgentTx(c, req(id)));
    expect(agent.activeDefinitionVersion).toBe(1);
  });
});
