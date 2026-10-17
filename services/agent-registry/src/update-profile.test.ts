import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx, getAgentTx } from './agents.js';
import { getDefinitionTx, updateAgentProfileTx } from './definitions.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const tools = [{ tool_id: 'web', version: 2, actions: ['search', 'fetch'] }];
const spec = {
  name: 'Original',
  description: 'old description',
  instructions: 'old instructions',
  model: { provider: 'anthropic', id: 'm1' },
  tools,
  triggers: { crons: ['0 9 * * *'] },
};
const NAME_MAX = 80;
const INSTRUCTIONS_MAX = 32768;

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

type ProfileResult = {
  definition?: { version: number };
  deployment?: { evalStatus: string; previousVersion: number };
  agent?: { activeDefinitionVersion: number };
  changed: boolean;
};

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('updateAgentProfile (requires DATABASE_URL)', () => {
  const user = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>, as: string = user): Promise<T> =>
    withUserContext(pool, as, fn);
  const mkAgent = async (s: object = spec): Promise<string> =>
    (await run((c) => createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(s) })))
      .id;
  const update = (id: string, extra: object = {}): Promise<ProfileResult> =>
    run((c) =>
      updateAgentProfileTx(c, { userId: user, agentId: id, expectedVersion: 1, ...extra }),
    ) as Promise<ProfileResult>;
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

  it('changes only the given fields, carries model and tools over, and activates a new version', async () => {
    const id = await mkAgent();
    const res = await update(id, { name: 'Renamed', instructions: 'new instructions' });
    expect(res.changed).toBe(true);
    expect(res.definition?.version).toBe(2);
    expect(res.agent?.activeDefinitionVersion).toBe(2);
    expect(res.deployment).toMatchObject({ evalStatus: 'not_required', previousVersion: 1 });
    expect(await specOf(id, 2)).toEqual({
      ...spec,
      name: 'Renamed',
      instructions: 'new instructions',
    });
    expect(await specOf(id, 1)).toEqual(spec);
    expect(await activeVersion(id)).toBe(2);
  });

  it('sets and clears the description', async () => {
    const id = await mkAgent();
    await update(id, { description: 'fresh' });
    expect((await specOf(id, 2)).description).toBe('fresh');
    const cleared = await run((c) =>
      updateAgentProfileTx(c, { userId: user, agentId: id, expectedVersion: 2, description: '' }),
    );
    expect(cleared.changed).toBe(true);
    expect(await specOf(id, 3)).not.toHaveProperty('description');
  });

  it('is a no-op when nothing differs', async () => {
    const id = await mkAgent();
    const res = await update(id, {
      name: 'Original',
      description: 'old description',
      instructions: 'old instructions',
    });
    expect(res.changed).toBe(false);
    expect(res.deployment).toBeUndefined();
    expect(await maxVersion(id)).toBe(1);
    expect(await activeVersion(id)).toBe(1);
    const bare = await mkAgent({ name: 'a', instructions: 'x', tools: [] });
    expect((await update(bare, { description: '' })).changed).toBe(false);
    expect(await maxVersion(bare)).toBe(1);
  });

  it('writes nothing for a stale expected version', async () => {
    const id = await mkAgent();
    const err = await errOf(update(id, { name: 'X', expectedVersion: 5 }));
    expect(err).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    expect(await maxVersion(id)).toBe(1);
    expect(await activeVersion(id)).toBe(1);
    expect(await specOf(id, 1)).toEqual(spec);
  });

  it('rejects invalid values and an empty request without writing', async () => {
    const id = await mkAgent();
    const bad = [
      { name: '' },
      { name: 'n'.repeat(NAME_MAX + 1) },
      { instructions: 'i'.repeat(INSTRUCTIONS_MAX + 1) },
    ];
    for (const b of bad) {
      expect((await errOf(update(id, b))).code).toBe(Code.InvalidArgument);
    }
    expect(await errOf(update(id))).toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: expect.stringContaining('profile_empty') as unknown,
    });
    expect(await maxVersion(id)).toBe(1);
    const ok = await update(id, { name: 'n'.repeat(NAME_MAX) });
    expect(ok.changed).toBe(true);
  });

  // Cross-tenant denial needs the non-superuser service role (RLS); see
  // services/platform-api/src/agent-model-isolation.test.ts.
});
