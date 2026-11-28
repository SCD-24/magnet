import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  ACTOR,
  CAP_REACHED,
  ENSURE,
  MAX_LOCK_POLLS,
  apply,
  approvedCount,
  as,
  decide,
  nameOf,
  expectCapReached,
  seed,
  signIn,
  signUpPending,
  statuses,
} from './__fixtures__/account-cap.js';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

describe.skipIf(!dbUrl)('account cap as a parameter (0250) (integration)', () => {
  it('treats p_cap NULL, 0, negative and omitted as 1, and honours a passed cap of 3', async () => {
    await inTx(async (c) => {
      expect(await approvedCount(c)).toBe(0);
      await seed(c, '1', 'approved', '2020-01-01Z');
      for (const cap of [null, 0, -5]) {
        await c.query('SAVEPOINT one');
        await signUpPending(c, '2');
        await expectCapReached(c, () => decide(c, '2', 'approved', cap));
        expect(await signIn(c, '3', cap, 'boss@x.io')).toBe('pending');
        await apply(c, cap, []);
        expect(await approvedCount(c)).toBe(1);
        await c.query('ROLLBACK TO SAVEPOINT one');
      }
      // A caller that sends no cap at all gets cap 1, never an unlimited path.
      await signUpPending(c, '2');
      await expectCapReached(c, () =>
        as(c, 'registry_service', () =>
          c.query('SELECT registry.decide_account($1, $2, $3)', [ACTOR, fixture('2'), 'approved']),
        ),
      );
      await signUpPending(c, '4');
      await decide(c, '2', 'approved', 3);
      await decide(c, '4', 'approved', 3);
      expect(await approvedCount(c)).toBe(3);
      await signUpPending(c, '5');
      await expectCapReached(c, () => decide(c, '5', 'approved', 3));
      expect(await signIn(c, '6', 3, 'boss@x.io')).toBe('pending');
      expect(await statuses(c, ['2', '4', '5'])).toEqual(['approved', 'approved', 'pending']);
    });
  });

  it('auto-approves an admin email only below the cap, new or existing pending user', async () => {
    await inTx(async (c) => {
      await seed(c, '1', 'approved', '2020-01-01Z');
      expect(await signIn(c, '2', 2, 'a@x.io')).toBe('approved');
      expect(await signIn(c, '3', 2, 'b@x.io')).toBe('pending');
      // The same pending admin signs in again: still at the cap, still pending.
      expect(await signIn(c, '3', 2, 'b@x.io')).toBe('pending');
      expect(await signIn(c, '3', 3, 'b@x.io')).toBe('approved');
      expect(await statuses(c, ['1', '2', '3'])).toEqual(['approved', 'approved', 'approved']);
    });
  });

  it('refuses decide_account approval at the cap with account_cap_reached and changes nothing', async () => {
    await inTx(async (c) => {
      await seed(c, '1', 'approved', '2020-01-01Z');
      await signUpPending(c, '2');
      const row = 'SELECT * FROM registry.account_status WHERE user_id = $1';
      const before = await as(c, 'registry_owner', () => c.query(row, [fixture('2')]));
      await expectCapReached(c, () => decide(c, '2', 'approved', 1));
      const after = await as(c, 'registry_owner', () => c.query(row, [fixture('2')]));
      expect(after.rows).toEqual(before.rows);
      expect(before.rows[0]).toMatchObject({ status: 'pending', decided_by: null });
      await asTenant(c, fixture('2'));
      const events = await c.query('SELECT 1 FROM event_log.event WHERE user_id = $1', [
        fixture('2'),
      ]);
      expect(events.rows).toEqual([]);
      // Rejecting is not limited by the cap; approving a rejected account is.
      await decide(c, '2', 'rejected', 1);
      await expectCapReached(c, () => decide(c, '2', 'approved', 1));
      expect(await statuses(c, ['2'])).toEqual(['rejected']);
    });
  });

  it('never approves (or rejects) a suspended account by hand, even below the cap', async () => {
    await inTx(async (c) => {
      await seed(c, '1', 'suspended', '2020-01-01Z');
      for (const status of ['approved', 'rejected']) {
        await c.query('SAVEPOINT s');
        await expect(decide(c, '1', status, 10)).rejects.toThrow(
          `invalid account transition suspended to ${status}`,
        );
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
      expect(await statuses(c, ['1'])).toEqual(['suspended']);
    });
  });

  it('suspends beyond the cap keeping listed admins first, oldest first, and restores in order', async () => {
    await inTx(async (c) => {
      // Oldest first: V (unverified admin email) 2019, O1 2020, O2 2021, A1 2023, A2 2024.
      await seed(c, 'V', 'approved', '2019-01-01Z', 'boss@x.io', false);
      await seed(c, '1', 'approved', '2020-01-01Z');
      await seed(c, '2', 'suspended', '2021-01-01Z');
      await seed(c, 'A', 'approved', '2023-01-01Z', 'boss@x.io');
      await seed(c, 'B', 'approved', '2024-01-01Z', 'second@x.io');
      await seed(c, 'P', 'pending', '2018-01-01Z');
      await seed(c, 'R', 'rejected', '2018-01-01Z');
      const all = ['A', 'B', 'V', '1', '2', 'P', 'R'];
      const admins = [' Boss@X.io ', 'second@x.io'];

      await apply(c, 2, admins);
      expect(await statuses(c, all)).toEqual([
        'approved',
        'approved',
        'suspended',
        'suspended',
        'suspended',
        'pending',
        'rejected',
      ]);
      await apply(c, 3, admins);
      expect(await statuses(c, all)).toEqual([
        'approved',
        'approved',
        'approved',
        'suspended',
        'suspended',
        'pending',
        'rejected',
      ]);
      await apply(c, 5, admins);
      expect(await statuses(c, all)).toEqual([
        'approved',
        'approved',
        'approved',
        'approved',
        'approved',
        'pending',
        'rejected',
      ]);
      await apply(c, 1, admins);
      expect((await statuses(c, all)).slice(0, 5)).toEqual([
        'approved',
        'suspended',
        'suspended',
        'suspended',
        'suspended',
      ]);
      // boss@x.io leaves the list: the next-oldest listed admin is the one kept.
      await apply(c, 1, ['second@x.io']);
      expect((await statuses(c, all)).slice(0, 5)).toEqual([
        'suspended',
        'approved',
        'suspended',
        'suspended',
        'suspended',
      ]);
      // Nothing is deleted: every account row is still there.
      expect((await statuses(c, all)).every((s) => s !== undefined)).toBe(true);
      // The caller sees the effect only through the function: no read of account_status.
      await as(c, 'platform_api_license', () =>
        expectDenied(c, 'SELECT 1 FROM registry.account_status', [], PG_INSUFFICIENT_PRIVILEGE),
      );
    });
  });

  it('ignores first_started_at and every runtime.instance_lease column', async () => {
    await inTx(async (c) => {
      await seed(c, '1', 'approved', '2020-01-01Z');
      await signUpPending(c, '2');
      await c.query("UPDATE runtime.instance SET first_started_at = '2000-01-01Z'");
      await as(c, 'platform_api_license', () =>
        c.query(
          `INSERT INTO runtime.instance_lease (status, max_accounts, expires_at)
           VALUES ('active', 100, now() + interval '1 year')`,
        ),
      );
      await expectCapReached(c, () => decide(c, '2', 'approved', null));
      expect(await signIn(c, '3', null, 'boss@x.io')).toBe('pending');
      await as(c, 'platform_api_license', () =>
        c.query(
          `UPDATE runtime.instance_lease
              SET status = 'revoked', max_accounts = 0, expires_at = now() - interval '1 day'`,
        ),
      );
      await c.query('UPDATE runtime.instance SET first_started_at = now()');
      await decide(c, '2', 'approved', 3);
      expect(await signIn(c, '3', 3, 'boss@x.io')).toBe('approved');
      await apply(c, 3, []);
      expect(await statuses(c, ['1', '2', '3'])).toEqual(['approved', 'approved', 'approved']);
    });
  });

  it('leaves one signature each, owned by registry_owner, and reads no lease', async () => {
    await inTx(async (c) => {
      const res = await c.query<Record<string, unknown>>(
        `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
                pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
                p.proconfig AS config,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_function_privilege('registry_service', p.oid, 'EXECUTE') AS service_exec,
                has_function_privilege('platform_api_license', p.oid, 'EXECUTE') AS license_exec,
                p.prosrc ILIKE '%instance_lease%' AS reads_lease
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'registry'
            AND p.proname IN ('ensure_user', 'decide_account', 'apply_account_cap',
                              'effective_account_cap')
          ORDER BY p.proname`,
      );
      const common = {
        owner: 'registry_owner',
        definer: true,
        config: ['search_path=pg_catalog, registry'],
        public_exec: false,
        reads_lease: false,
      };
      expect(res.rows).toEqual([
        {
          name: 'apply_account_cap',
          args: 'p_cap integer, p_admin_emails text[]',
          ...common,
          service_exec: false,
          license_exec: true,
        },
        {
          name: 'decide_account',
          args: 'p_actor ulid, p_target ulid, p_status text, p_cap integer',
          ...common,
          service_exec: true,
          license_exec: false,
        },
        {
          name: 'ensure_user',
          args:
            'p_id ulid, p_issuer text, p_subject text, p_username text, p_email text, ' +
            'p_email_verified boolean, p_name text, p_is_admin_email boolean, p_cap integer',
          ...common,
          service_exec: true,
          license_exec: false,
        },
      ]);
      const lease = await c.query(
        "SELECT has_table_privilege('registry_owner', 'runtime.instance_lease', 'SELECT') AS r",
      );
      expect(lease.rows).toEqual([{ r: false }]);
    });
  });
});

/** A sign-in as registry_service with the admin flag and verified flag given; returns the status. */
async function signInAs(c: pg.Client, s: string, email: string, verified: boolean, admin: boolean) {
  const params = [fixture(s), 'iss', `cap-${s}`, nameOf(s), email, verified, null, admin, 1];
  const res = await as(c, 'registry_service', () => c.query<{ status: string }>(ENSURE, params));
  return res.rows[0]?.status;
}

/** The stored email and its verified flag, read as registry_owner. */
async function storedEmail(c: pg.Client, s: string): Promise<unknown> {
  const sql = 'SELECT email, email_verified FROM registry.account_status WHERE user_id = $1';
  return (await as(c, 'registry_owner', () => c.query(sql, [fixture(s)]))).rows[0];
}

describe.skipIf(!dbUrl)(
  'telling a listed admin apart after an upgrade (0251) (integration)',
  () => {
    it('keeps the oldest approved account when no stored verified email is in the list', async () => {
      await inTx(async (c) => {
        // Backfilled accounts (0136) have no email; W has the listed email, unverified.
        await seed(c, '1', 'approved', '2020-01-01Z');
        await seed(c, '2', 'approved', '2021-01-01Z');
        await seed(c, 'W', 'approved', '2023-01-01Z', 'boss@x.io', false);
        await seed(c, '0', 'suspended', '2022-01-01Z');
        await apply(c, 1, ['boss@x.io']);
        expect(await statuses(c, ['W', '1', '2', '0'])).toEqual([
          'suspended',
          'approved',
          'suspended',
          'suspended',
        ]);
      });
    });

    it('stores the verified email of an approved or suspended account at sign-in, so apply keeps the admin', async () => {
      await inTx(async (c) => {
        await seed(c, '1', 'approved', '2020-01-01Z');
        await seed(c, '2', 'approved', '2021-01-01Z');
        await apply(c, 1, ['boss@x.io']);
        expect(await statuses(c, ['1', '2'])).toEqual(['approved', 'suspended']);
        // An unverified email is never stored as verified and never counts.
        expect(await signInAs(c, '2', 'boss@x.io', false, false)).toBe('suspended');
        expect(await storedEmail(c, '2')).toEqual({ email: null, email_verified: false });
        await apply(c, 1, ['boss@x.io']);
        expect(await statuses(c, ['1', '2'])).toEqual(['approved', 'suspended']);
        // The verified sign-in stores the email; ensure_user itself restores nobody.
        expect(await signIn(c, '2', 1, 'Boss@X.io')).toBe('suspended');
        expect(await storedEmail(c, '2')).toEqual({ email: 'boss@x.io', email_verified: true });
        await apply(c, 1, ['boss@x.io']);
        expect(await statuses(c, ['1', '2'])).toEqual(['suspended', 'approved']);
        // An approved account's verified email is stored too, admin flag or not.
        expect(await signInAs(c, '2', 'new@x.io', true, false)).toBe('approved');
        expect(await storedEmail(c, '2')).toEqual({ email: 'new@x.io', email_verified: true });
      });
    });

    it('leaves a pending or rejected account untouched by a verified sign-in that is not an admin', async () => {
      await inTx(async (c) => {
        await signUpPending(c, '3');
        await seed(c, '4', 'rejected', '2020-01-01Z');
        expect(await signInAs(c, '3', 'p@x.io', true, false)).toBe('pending');
        expect(await signInAs(c, '4', 'r@x.io', true, false)).toBe('rejected');
        expect(await storedEmail(c, '3')).toEqual({ email: null, email_verified: false });
        expect(await storedEmail(c, '4')).toEqual({ email: null, email_verified: false });
      });
    });
  },
);

/** Whether the backend `pid` comes to wait for a lock, read through `c`. */
async function waitsForLock(c: pg.Client, pid: number): Promise<boolean> {
  const sql = 'SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted';
  for (let i = 0; i < MAX_LOCK_POLLS; i += 1) {
    if (Number((await c.query<{ n: number }>(sql, [pid])).rows[0]?.n) > 0) return true;
  }
  return false;
}

/** Deletes this test's committed users (account rows cascade) as registry_owner. */
async function removeUsers(c: pg.Client, ss: string[]): Promise<void> {
  await c.query('SET ROLE registry_owner');
  await c.query('DELETE FROM registry."user" WHERE id = ANY($1)', [ss.map(fixture)]);
  await c.query('RESET ROLE');
}

describe.skipIf(!dbUrl)('account cap under concurrency (0250) (integration)', () => {
  it('lets exactly one of two concurrent approvals at cap - 1 through', async () => {
    await inTx(() => Promise.resolve()); // migrated
    const a = new pg.Client({ connectionString: dbUrl });
    const b = new pg.Client({ connectionString: dbUrl });
    await Promise.all([a.connect(), b.connect()]);
    try {
      // Committed: one pending account T. Nothing approved yet, so cap 1 is cap - 1 = 0 away.
      await a.query('BEGIN');
      expect(await approvedCount(a)).toBe(0);
      await signUpPending(a, 'T');
      await a.query('COMMIT');

      // a: an admin sign-up takes the last place and holds the cap lock, uncommitted.
      await a.query('BEGIN');
      expect(await signIn(a, 'N', 1, 'n@x.io')).toBe('approved');
      // b: an admin approval of T at the same cap must wait for a.
      const bPid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
      await b.query('BEGIN');
      const bDecide = decide(b, 'T', 'approved', 1).then(
        () => 'approved',
        (e: unknown) => e,
      );
      expect(await waitsForLock(a, Number(bPid))).toBe(true);
      await a.query('COMMIT');
      expect(await bDecide).toMatchObject(CAP_REACHED);
      // Read and clean up while b (aborted) still holds the cap lock.
      await a.query('BEGIN');
      expect(await statuses(a, ['N', 'T'])).toEqual(['approved', 'pending']);
      await a.query('COMMIT');
      await removeUsers(a, ['N', 'T']);
      await b.query('ROLLBACK');
    } finally {
      await Promise.all([a.query('ROLLBACK'), b.query('ROLLBACK')]);
      try {
        await removeUsers(a, ['N', 'T']);
      } finally {
        await Promise.all([a.end(), b.end()]);
      }
    }
  });
});
