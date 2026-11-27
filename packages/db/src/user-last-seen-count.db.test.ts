import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8)';
const COUNT = 'SELECT * FROM registry.count_accounts()';

type Counts = { total: number; approved: number; active_30d: number };

/** Runs the ensure_user sign-in path as the registry service. */
async function signIn(c: pg.Client, id: string, subject: string): Promise<void> {
  await c.query('SET LOCAL ROLE registry_service');
  await c.query(ensure, [id, 'iss', subject, `u${id.slice(-2)}`, null, false, null, false]);
  await c.query('RESET ROLE');
}

/** Reads or sets last_seen_at as registry_owner (the table is FORCE RLS). */
async function seenAt(c: pg.Client, id: string, set?: string): Promise<Date | null> {
  await c.query('SET LOCAL ROLE registry_owner');
  if (set !== undefined) {
    await c.query('UPDATE registry."user" SET last_seen_at = $2 WHERE id = $1', [id, set]);
  }
  const res = await c.query<{ last_seen_at: Date | null }>(
    'SELECT last_seen_at FROM registry."user" WHERE id = $1',
    [id],
  );
  await c.query('RESET ROLE');
  return res.rows[0]?.last_seen_at ?? null;
}

async function counts(c: pg.Client): Promise<Counts> {
  await c.query('SET LOCAL ROLE registry_service');
  try {
    const res = await c.query<Counts>(COUNT);
    expect(res.rows).toHaveLength(1);
    return res.rows[0] as Counts;
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('user last_seen_at and count_accounts (0247) (integration)', () => {
  it('stamps a new user and writes again only after a day', async () => {
    await inTx(async (c) => {
      await signIn(c, fixture('1'), 'ls-1');
      const first = await seenAt(c, fixture('1'));
      expect(first).toBeInstanceOf(Date);

      // Seen an hour ago: a second sign-in leaves the stamp alone.
      const hourAgo = await seenAt(c, fixture('1'), new Date(Date.now() - 3_600_000).toISOString());
      await signIn(c, fixture('1'), 'ls-1');
      expect((await seenAt(c, fixture('1')))?.getTime()).toBe(hourAgo?.getTime());

      // Seen two days ago: the next sign-in moves it to now.
      const old = new Date(Date.now() - 2 * 86_400_000);
      await seenAt(c, fixture('1'), old.toISOString());
      await signIn(c, fixture('1'), 'ls-1');
      const moved = await seenAt(c, fixture('1'));
      expect(moved?.getTime()).toBeGreaterThan(old.getTime() + 86_400_000);

      // A user from before the column (NULL) is stamped on the next sign-in.
      await c.query('SET LOCAL ROLE registry_owner');
      await c.query('UPDATE registry."user" SET last_seen_at = NULL WHERE id = $1', [fixture('1')]);
      await c.query('RESET ROLE');
      await signIn(c, fixture('1'), 'ls-1');
      expect(await seenAt(c, fixture('1'))).toBeInstanceOf(Date);
    });
  });

  it('counts total, approved and active in 30 days, across tenants', async () => {
    await inTx(async (c) => {
      const before = await counts(c);
      await signIn(c, fixture('1'), 'ct-1');
      await signIn(c, fixture('2'), 'ct-2');
      await signIn(c, fixture('3'), 'ct-3');
      // 1 stays pending, 2 is approved, 3 has no status row (reads as not approved).
      await c.query('SET LOCAL ROLE registry_service');
      await c.query('SELECT registry.decide_account($1, $2, $3)', [
        fixture('9'),
        fixture('2'),
        'approved',
      ]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE registry_owner');
      await c.query('DELETE FROM registry.account_status WHERE user_id = $1', [fixture('3')]);
      await c.query('RESET ROLE');
      // 1 seen now, 2 seen 29 days ago, 3 seen 31 days ago.
      await seenAt(c, fixture('2'), new Date(Date.now() - 29 * 86_400_000).toISOString());
      await seenAt(c, fixture('3'), new Date(Date.now() - 31 * 86_400_000).toISOString());

      const after = await counts(c);
      expect(after.total - before.total).toBe(3);
      expect(after.approved - before.approved).toBe(1);
      expect(after.active_30d - before.active_30d).toBe(2);
    });
  });

  it('returns integers only: one row, three integer columns', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      const res = await c.query(COUNT);
      expect(res.fields.map((f) => f.name)).toEqual(['total', 'approved', 'active_30d']);
      expect(res.rows).toHaveLength(1);
      for (const v of Object.values(res.rows[0] as Record<string, unknown>)) {
        expect(Number.isInteger(v)).toBe(true);
      }
    });
  });

  it('gives a non-owner role no rows, and only registry_service may call the function', async () => {
    await inTx(async (c) => {
      await signIn(c, fixture('1'), 'gr-1');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      // The service role sees no rows of the FORCE RLS table directly, so the function is the only way.
      const direct = await c.query('SELECT id FROM registry."user"');
      expect(direct.rows).toEqual([]);
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'platform_api_license']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, COUNT, [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'SELECT last_seen_at FROM registry."user"',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('is not executable by PUBLIC and is owned by registry_owner', async () => {
    await inTx(async (c) => {
      const res = await c.query<{ owner: string; public_exec: boolean; security_definer: boolean }>(
        `SELECT pg_get_userbyid(p.proowner) AS owner,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                p.prosecdef AS security_definer
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'registry' AND p.proname = 'count_accounts'`,
      );
      expect(res.rows).toEqual([
        { owner: 'registry_owner', public_exec: false, security_definer: true },
      ]);
    });
  });
});
