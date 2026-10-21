import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { getPrefs, setPrefs, type Prefs, type PrefsInput } from './channel-prefs.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const RADIX = 32;
const BATCH_DEFAULT = 900;
const BATCH_A = 120;
const BATCH_B = 240;
const unique = (): string =>
  '0' +
  Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * RADIX)]).join('');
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
const base: PrefsInput = { timezone: 'Europe/Berlin', batchWindowSecs: BATCH_DEFAULT };

// Skipped without DATABASE_URL: these tests need a Postgres migrated through 0023.
describe.skipIf(!hasDb)('notification prefs versioning (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const as = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mkAgent = async (): Promise<string> =>
    (
      await as(user, (c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(spec) }),
      )
    ).id;
  const get = (id: string, u = user): Promise<Prefs> => as(u, (c) => getPrefs(c, u, id));
  const set = (
    id: string,
    prefs: PrefsInput | undefined,
    expected?: number,
    u = user,
  ): Promise<Prefs> => as(u, (c) => setPrefs(c, u, id, prefs, expected));
  const errOf = async (p: Promise<unknown>): Promise<ConnectError> =>
    ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e));
  const rowCount = async (id: string): Promise<number> =>
    (
      await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM registry.agent_notification_prefs WHERE agent_id = $1',
        [id],
      )
    ).rows[0]?.n ?? 0;

  beforeAll(async () => {
    for (const u of [user, other]) {
      await as(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it('returns version 0 and defaults when no row is stored', async () => {
    const id = await mkAgent();
    const prefs = await get(id);
    expect(prefs).toEqual({ timezone: 'UTC', batchWindowSecs: BATCH_DEFAULT, version: 0 });
    expect(prefs.quietStartMin).toBeUndefined();
    expect(prefs.quietEndMin).toBeUndefined();
  });

  it('creates at version 1 with expectedVersion 0, then increments from the current version', async () => {
    const id = await mkAgent();
    expect((await set(id, base, 0)).version).toBe(1);
    expect(await get(id)).toMatchObject({ version: 1, timezone: 'Europe/Berlin' });
    const next = await set(id, { ...base, quietStartMin: 1320, quietEndMin: 420 }, 1);
    expect(next).toMatchObject({ version: 2, quietStartMin: 1320, quietEndMin: 420 });
    expect(await get(id)).toEqual(next);
  });

  it('rejects a stale expectedVersion with Aborted version_conflict and leaves the row', async () => {
    const id = await mkAgent();
    await set(id, base, 0);
    for (const stale of [0, 2, 5]) {
      const err = await errOf(set(id, { ...base, batchWindowSecs: BATCH_A }, stale));
      expect(err).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    }
    expect(await get(id)).toMatchObject({ version: 1, batchWindowSecs: BATCH_DEFAULT });
  });

  it('is last-write-wins without expectedVersion and still increments', async () => {
    const id = await mkAgent();
    expect((await set(id, base)).version).toBe(1);
    expect((await set(id, { ...base, batchWindowSecs: BATCH_A })).version).toBe(2);
    expect(await get(id)).toMatchObject({ version: 2, batchWindowSecs: BATCH_A });
  });

  it('ignores prefs.version on input', async () => {
    const id = await mkAgent();
    const withVersion = { ...base, version: 99 } as PrefsInput;
    expect((await set(id, withVersion, 0)).version).toBe(1);
    expect((await set(id, withVersion, 1)).version).toBe(2);
  });

  it('defaults an empty timezone to UTC', async () => {
    const id = await mkAgent();
    expect((await set(id, { ...base, timezone: '' }, 0)).timezone).toBe('UTC');
  });

  it.each([
    ['one quiet bound only', { ...base, quietStartMin: 5 }],
    ['minute 1440', { ...base, quietStartMin: 1440, quietEndMin: 0 }],
    ['batch 59', { ...base, batchWindowSecs: 59 }],
    ['bad timezone', { ...base, timezone: 'Mars/Base' }],
  ])('rejects invalid input (%s) and writes no row', async (_name, prefs) => {
    const id = await mkAgent();
    expect((await errOf(set(id, prefs, 0))).code).toBe(Code.InvalidArgument);
    expect(await rowCount(id)).toBe(0);
  });

  it("returns NotFound for another user's or a nonexistent agent, writing nothing", async () => {
    const id = await mkAgent();
    expect((await errOf(get(id, other))).code).toBe(Code.NotFound);
    expect((await errOf(set(id, base, 0, other))).code).toBe(Code.NotFound);
    expect((await errOf(get(unique()))).code).toBe(Code.NotFound);
    expect((await errOf(set(unique(), base, 0))).code).toBe(Code.NotFound);
    expect(await rowCount(id)).toBe(0);
  });

  const race = async (id: string, expected: number): Promise<void> => {
    const results = await Promise.allSettled([
      set(id, { ...base, batchWindowSecs: BATCH_A }, expected),
      set(id, { ...base, batchWindowSecs: BATCH_B }, expected),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(ConnectError.from(rejected[0]?.reason)).toMatchObject({
      code: Code.Aborted,
      rawMessage: 'version_conflict',
    });
    expect((await get(id)).version).toBe(expected + 1);
  };

  it('lets exactly one of two concurrent first writes (expected 0) win', async () => {
    await race(await mkAgent(), 0);
  });

  it('lets exactly one of two concurrent updates (expected 1) win', async () => {
    const id = await mkAgent();
    await set(id, base, 0);
    await race(id, 1);
  });
});
