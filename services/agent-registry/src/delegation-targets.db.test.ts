import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { getDefinitionTx } from './definitions.js';
import { setDelegationTargetsTx } from './delegation-targets.js';
import { isRisky, parseSpec } from './spec/validate.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const spec = {
  name: 'Lead',
  instructions: 'coordinate',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [{ tool_id: 'web', version: 2, actions: ['search'] }],
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

type TargetsResult = { definition?: { version: number }; deployment?: unknown; changed: boolean };

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('setDelegationTargets (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>, as: string = user): Promise<T> =>
    withUserContext(pool, as, fn);
  const mkAgent = async (as: string = user): Promise<string> =>
    (
      await run(
        (c) => createAgentTx(c, { userId: as, handle: handleName(), specJson: bytes(spec) }),
        as,
      )
    ).id;
  const setTargets = (id: string, to: string[], expectedVersion = 1): Promise<TargetsResult> =>
    run((c) =>
      setDelegationTargetsTx(c, {
        userId: user,
        agentId: id,
        expectedVersion,
        canDelegateTo: to,
      }),
    ) as Promise<TargetsResult>;
  const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
    ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));
  const versionCount = async (id: string): Promise<number> =>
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
    for (const u of [user, other]) {
      await run(
        (c) => c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
        u,
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('writes a non-risky next version carrying model and tools, and activates it', async () => {
    const lead = await mkAgent();
    const mate = await mkAgent();
    const res = await setTargets(lead, [mate]);
    expect(res.changed).toBe(true);
    expect(res.definition?.version).toBe(2);
    expect(res.deployment).toMatchObject({ evalStatus: 'not_required', previousVersion: 1 });
    const next = await specOf(lead, 2);
    expect(next).toEqual({ ...spec, collaboration: { can_delegate_to: [mate] } });
    expect(isRisky(parseSpec(bytes(spec)), parseSpec(bytes(next)))).toBe(false);
  });

  it('rejects an agent of another user, an unknown id and self without writing', async () => {
    const lead = await mkAgent();
    const foreign = await mkAgent(other);
    for (const bad of [[foreign], [unique()], [lead]]) {
      expect((await errOf(setTargets(lead, bad))).code).toBe(Code.InvalidArgument);
    }
    expect(await versionCount(lead)).toBe(1);
  });

  it('rejects a stale expected version', async () => {
    const lead = await mkAgent();
    const err = await errOf(setTargets(lead, [], 5));
    expect(err).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    expect(await versionCount(lead)).toBe(1);
  });

  it('is a no-op when the set is unchanged, and clearing removes the field', async () => {
    const lead = await mkAgent();
    const mate = await mkAgent();
    expect((await setTargets(lead, [])).changed).toBe(false);
    expect(await versionCount(lead)).toBe(1);
    await setTargets(lead, [mate]);
    const same = await setTargets(lead, [mate], 2);
    expect(same.changed).toBe(false);
    expect(same.deployment).toBeUndefined();
    expect(await versionCount(lead)).toBe(2);
    expect((await setTargets(lead, [], 2)).changed).toBe(true);
    expect(await specOf(lead, 3)).not.toHaveProperty('collaboration');
  });
});
