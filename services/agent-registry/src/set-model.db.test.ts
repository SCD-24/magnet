import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { SELECT_AGENT, toRuntimeAgent } from './agent-row.js';
import type { RuntimeAgentRow } from './agent-row.js';
import { createAgentTx, getAgentTx } from './agents.js';
import {
  createDefinitionVersionTx,
  deployDefinitionTx,
  getDefinitionTx,
  setAgentEffortTx,
  setAgentModelTx,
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

const LOCK_WAIT_TIMEOUT_MS = 3000;
const LOCK_TEST_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 20;
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

type SetModelResult = { definition?: { version: number }; changed: boolean };

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('setAgentModel unpin and concurrency (requires DATABASE_URL)', () => {
  const user = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const mkAgent = async (s: object = spec): Promise<string> => {
    const created = await run((c) =>
      createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(s) }),
    );
    return created.id;
  };
  const setModel = (id: string, extra: object = {}): Promise<SetModelResult> =>
    run((c) =>
      setAgentModelTx(c, {
        userId: user,
        agentId: id,
        provider: '',
        model: '',
        expectedVersion: 1,
        ...extra,
      }),
    ) as Promise<SetModelResult>;
  const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
    ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));
  const maxVersion = async (id: string): Promise<number> =>
    (
      await run((c) =>
        c.query<{ v: number }>(
          'SELECT max(version)::int AS v FROM registry.agent_definition WHERE agent_id = $1',
          [id],
        ),
      )
    ).rows[0]?.v ?? 0;
  const activeVersion = async (id: string): Promise<number | undefined> =>
    (await run((c) => getAgentTx(c, { userId: user, agentId: id }))).activeDefinitionVersion;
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

  afterAll(async () => {
    await pool.end();
  });

  type Deployed = SetModelResult & { deployment?: { evalStatus?: string } };

  it('deploys a model repin and unpin as not_required', async () => {
    const id = await mkAgent();
    const repin = (await setModel(id, { provider: 'openai', model: 'b' })) as Deployed;
    expect(repin.changed).toBe(true);
    expect(repin.deployment?.evalStatus).toBe('not_required');
    expect(await activeVersion(id)).toBe(2);
    expect(await specOf(id, 2)).toMatchObject({ model: { provider: 'openai', id: 'b' } });
    const unpin = (await setModel(id, { expectedVersion: 2 })) as Deployed;
    expect(unpin.deployment?.evalStatus).toBe('not_required');
    expect((await specOf(id, 3)).model).toBeUndefined();
  });

  it('deploys a model pin on an unpinned agent as not_required', async () => {
    const bare = { name: 'a', instructions: 'x', tools: [] };
    const id = await mkAgent(bare);
    const res = (await setModel(id, { provider: 'openai', model: 'b' })) as Deployed;
    expect(res.deployment?.evalStatus).toBe('not_required');
    expect(await activeVersion(id)).toBe(2);
  });

  it('is a no-op for the same model and for unpinning an unpinned agent', async () => {
    const id = await mkAgent();
    const same = await setModel(id, { provider: 'anthropic', model: 'm1' });
    expect(same.changed).toBe(false);
    expect(await maxVersion(id)).toBe(1);
    expect(await activeVersion(id)).toBe(1);
    const bare = { name: 'a', instructions: 'x', tools: [] };
    const bareId = await mkAgent(bare);
    expect((await setModel(bareId)).changed).toBe(false);
    expect(await maxVersion(bareId)).toBe(1);
    expect(await activeVersion(bareId)).toBe(1);
  });

  it('rejects half-set and unknown providers', async () => {
    const id = await mkAgent();
    const cases = [
      { provider: 'openai', model: '' },
      { provider: '', model: 'gpt-x' },
      { provider: 'nope', model: 'x' },
    ];
    for (const c of cases) {
      expect((await errOf(setModel(id, c))).code).toBe(Code.InvalidArgument);
    }
    expect((await errOf(setModel(id, cases[0]))).rawMessage).toBe('model_incomplete');
    expect((await errOf(setModel(id, cases[2]))).rawMessage).toBe('unknown_provider');
    expect(await maxVersion(id)).toBe(1);
  });

  it('rejects a stale expected version with Aborted', async () => {
    const id = await mkAgent();
    const err = await errOf(setModel(id, { expectedVersion: 5 }));
    expect(err).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
  });

  const setEffort = (id: string, effort: string, expectedVersion: number) =>
    run((c) => setAgentEffortTx(c, { userId: user, agentId: id, effort, expectedVersion }));
  const runtimeEffort = async (id: string): Promise<string> => {
    const sql = `${SELECT_AGENT} WHERE a.id = $1`;
    const res = await run((c) => c.query<RuntimeAgentRow>(sql, [id]));
    const [row] = res.rows.map(toRuntimeAgent);
    return row?.effort ?? 'no agent';
  };

  it('versions and deploys an effort change, keeps it on repin, and clears it', async () => {
    const id = await mkAgent();
    const set = await setEffort(id, 'high', 1);
    expect(set).toMatchObject({ activeDefinitionVersion: 2, effort: 'high' });
    expect(await specOf(id, 2)).toEqual({ ...spec, effort: 'high' });
    expect(await runtimeEffort(id)).toBe('high');
    await setModel(id, { provider: 'openai', model: 'b', expectedVersion: 2 });
    expect(await specOf(id, 3)).toMatchObject({ effort: 'high' });
    const cleared = await setEffort(id, '', 3);
    expect(cleared).toMatchObject({ activeDefinitionVersion: 4, effort: '' });
    expect(await specOf(id, 4)).not.toHaveProperty('effort');
    expect(await runtimeEffort(id)).toBe('');
  });

  it('is a no-op for the same effort and rejects stale or unknown input', async () => {
    const id = await mkAgent({ ...spec, effort: 'low' });
    expect(await setEffort(id, 'low', 1)).toMatchObject({ effort: 'low' });
    const stale = await errOf(setEffort(id, 'high', 5));
    expect(stale).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    expect((await errOf(setEffort(id, 'max', 1))).code).toBe(Code.InvalidArgument);
    expect(await maxVersion(id)).toBe(1);
  });

  const waitForLockWaiter = async (holderPid: number): Promise<void> => {
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const res = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [holderPid],
      );
      if ((res.rows[0]?.n ?? 0) >= 1) return;
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
    throw new Error('second call never started waiting on the agent row lock');
  };

  it(
    'serializes concurrent calls: the waiter gets version_conflict',
    async () => {
      const id = await mkAgent();
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query("SELECT set_config('app.user_id', $1, true)", [user]);
        const locked = await holder.query('SELECT 1 FROM registry.agent WHERE id = $1 FOR UPDATE', [
          id,
        ]);
        expect(locked.rowCount).toBe(1);
        const pidRes = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const holderPid = pidRes.rows[0]?.pid ?? 0;
        const waiter = errOf(setModel(id, { provider: 'openai', model: 'b' }));
        await waitForLockWaiter(holderPid);
        const req = { userId: user, agentId: id };
        await createDefinitionVersionTx(holder, { ...req, specJson: bytes(spec) });
        await deployDefinitionTx(holder, { ...req, version: 2, acknowledgeUnevaluated: false });
        await holder.query('COMMIT');
        expect(await waiter).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
      expect(await maxVersion(id)).toBe(2);
    },
    LOCK_TEST_TIMEOUT_MS,
  );
});
