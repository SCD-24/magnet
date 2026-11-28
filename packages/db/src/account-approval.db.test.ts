import { EVENT_TYPES } from '@magnet/runtime-contracts';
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

describe.skipIf(!dbUrl)('account approval (0136) (integration)', () => {
  const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8)';
  const ensureWithCap = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)';
  const statusOf = async (c: pg.Client, id: string): Promise<Record<string, unknown>> => {
    await c.query('RESET ROLE');
    await c.query('SET LOCAL ROLE registry_owner');
    const res = await c.query('SELECT * FROM registry.account_status WHERE user_id = $1', [id]);
    await c.query('RESET ROLE');
    return res.rows[0] as Record<string, unknown>;
  };

  it('backfills existing users as approved with no email and stores no admin flag', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(ensure, [fixture('1'), 'iss', 'bf-1', 'bf', null, false, null, false]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE registry_owner');
      await c.query('DELETE FROM registry.account_status WHERE user_id = $1', [fixture('1')]);
      await c.query(
        `INSERT INTO registry.account_status (user_id, email, status)
        SELECT u.id, NULL, 'approved' FROM registry."user" u
        WHERE u.id = $1 ON CONFLICT (user_id) DO NOTHING`,
        [fixture('1')],
      );
      await c.query('RESET ROLE');
      const row = await statusOf(c, fixture('1'));
      expect(row).toMatchObject({ status: 'approved', email: null });
      expect('is_admin' in row).toBe(false);
    });
  });

  it('treats a user with no account_status row as pending, read-only', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(ensure, [fixture('1'), 'iss', 'm-1', 'm', null, false, null, false]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE registry_owner');
      await c.query('DELETE FROM registry.account_status WHERE user_id = $1', [fixture('1')]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE registry_service');
      const existing = await c.query(ensure, [
        fixture('2'),
        'iss',
        'm-1',
        'm',
        null,
        false,
        null,
        false,
      ]);
      expect(existing.rows[0]).toMatchObject({
        id: fixture('1'),
        status: 'pending',
        created: false,
      });
      expect(Object.keys(existing.rows[0] as object)).not.toContain('is_admin');
      const get = 'SELECT registry.get_account_status($1) AS status';
      expect((await c.query(get, [fixture('1')])).rows[0]).toEqual({ status: 'pending' });
      expect((await c.query(get, [fixture('F')])).rows[0]).toEqual({ status: 'pending' });
      expect(await statusOf(c, fixture('1'))).toBeUndefined();
      expect(await statusOf(c, fixture('F'))).toBeUndefined();
    });
  });

  it('get_account_status is executable by registry_service and scheduler_service only', async () => {
    await inTx(async (c) => {
      // The scheduler reads one status string (0252), with no table privilege in registry.
      await c.query('SET LOCAL ROLE scheduler_service');
      const get = 'SELECT registry.get_account_status($1) AS status';
      expect((await c.query(get, [fixture('1')])).rows[0]).toEqual({ status: 'pending' });
      await expectDenied(
        c,
        'SELECT status FROM registry.account_status',
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(
        c,
        'SELECT registry.get_account_status($1)',
        [fixture('1')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('decide_account allows only pending->approved/rejected and rejected->approved, never self', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      const decide = 'SELECT registry.decide_account($1, $2, $3)';
      await c.query(ensure, [fixture('1'), 'iss', 't-1', 't', null, false, null, false]);
      await c.query('SAVEPOINT s2');
      await expect(c.query(decide, [fixture('1'), fixture('1'), 'approved'])).rejects.toThrow(
        /must differ/,
      );
      await c.query('ROLLBACK TO SAVEPOINT s2');
      await c.query(decide, [fixture('9'), fixture('1'), 'approved']);
      await c.query('SAVEPOINT s2');
      await expect(c.query(decide, [fixture('9'), fixture('1'), 'approved'])).rejects.toThrow(
        /invalid account transition/,
      );
      await c.query('ROLLBACK TO SAVEPOINT s2');
      await expect(c.query(decide, [fixture('9'), fixture('1'), 'rejected'])).rejects.toThrow(
        /invalid account transition/,
      );
      await c.query('ROLLBACK TO SAVEPOINT s2');
      expect(await statusOf(c, fixture('1'))).toMatchObject({ status: 'approved' });
    });
  });

  it('registers new users pending, admin emails approved, unverified emails untrusted', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      const pending = await c.query(ensure, [
        fixture('1'),
        'iss',
        'p-1',
        'p',
        'A@X.io',
        true,
        'A',
        false,
      ]);
      expect(pending.rows[0]).toMatchObject({ status: 'pending', created: true });
      const admin = await c.query(ensure, [
        fixture('2'),
        'iss',
        'p-2',
        'adm',
        'Boss@X.io',
        true,
        'B',
        true,
      ]);
      expect(admin.rows[0]).toMatchObject({ status: 'approved' });
      const unverified = await c.query(ensure, [
        fixture('3'),
        'iss',
        'p-3',
        'u',
        'Boss@X.io',
        false,
        'U',
        true,
      ]);
      expect(unverified.rows[0]).toMatchObject({ status: 'pending' });
      // The second approved account: a cap of 2 (0250) leaves room for the promotion.
      const promoted = await c.query(ensureWithCap, [
        fixture('1'),
        'iss',
        'p-1',
        'p',
        'a@x.io',
        true,
        'A',
        true,
        2,
      ]);
      expect(promoted.rows[0]).toMatchObject({ status: 'approved', created: false });
      expect(Object.keys(promoted.rows[0] as object)).not.toContain('is_admin');
      expect(await statusOf(c, fixture('2'))).toMatchObject({ email: 'boss@x.io' });
      // Stored for display only, flagged unverified; no name column.
      const unv = await statusOf(c, fixture('3'));
      expect(unv).toMatchObject({ email: 'boss@x.io', email_verified: false });
      expect('name' in (unv ?? {})).toBe(false);
      expect(await statusOf(c, fixture('1'))).toMatchObject({ email_verified: true });
      const listed = await c.query('SELECT * FROM registry.list_pending_accounts()');
      const row = listed.rows.find((r: { user_id: string }) => r.user_id === fixture('3'));
      expect(row).toMatchObject({ username: 'u', email: 'boss@x.io', email_verified: false });
      expect(Object.keys(row as object)).not.toContain('name');
    });
  });

  it('re-registering a rejected verified email is rejected; approving it later is allowed', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(ensure, [fixture('1'), 'iss', 'r-1', 'r', 'r@x.io', true, 'R', false]);
      await c.query('SELECT registry.decide_account($1, $2, $3)', [
        fixture('9'),
        fixture('1'),
        'rejected',
      ]);
      const again = await c.query(ensure, [
        fixture('2'),
        'iss',
        'r-2',
        'r2',
        'R@x.io',
        true,
        'R',
        false,
      ]);
      expect(again.rows[0]).toMatchObject({ status: 'rejected', created: true });
      await c.query('SELECT registry.decide_account($1, $2, $3)', [
        fixture('9'),
        fixture('1'),
        'approved',
      ]);
      expect(await statusOf(c, fixture('1'))).toMatchObject({
        status: 'approved',
        decided_by: fixture('9'),
      });
      const rejected = await c.query('SELECT * FROM registry.list_rejected_accounts()');
      expect(rejected.rows.map((r: { user_id: string }) => r.user_id)).toEqual([fixture('2')]);
      expect(rejected.rows[0]).toMatchObject({
        username: 'r2',
        email: 'r@x.io',
        email_verified: true,
      });
      await expect(
        c.query('SELECT registry.decide_account($1, $2, $3)', [
          fixture('9'),
          fixture('F'),
          'approved',
        ]),
      ).rejects.toThrow(/not found/);
    });
  });

  it('decide_account appends account.approved / account.rejected events', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(ensure, [fixture('1'), 'iss', 'e-1', 'e', 'e@x.io', true, 'E', false]);
      await c.query('SELECT registry.decide_account($1, $2, $3)', [
        fixture('9'),
        fixture('1'),
        'rejected',
      ]);
      await c.query('SELECT registry.decide_account($1, $2, $3)', [
        fixture('9'),
        fixture('1'),
        'approved',
      ]);
      const pendingList = await c.query('SELECT * FROM registry.list_pending_accounts()');
      expect(
        pendingList.rows.find((r: { user_id: string }) => r.user_id === fixture('1')),
      ).toBeUndefined();
      await c.query('RESET ROLE');
      await asTenant(c, fixture('1'));
      const res = await c.query<{ type: string; payload: { actor: string; target: string } }>(
        'SELECT type, payload FROM event_log.event WHERE user_id = $1 ORDER BY type',
        [fixture('1')],
      );
      expect(res.rows.map((r) => r.type)).toEqual([
        EVENT_TYPES.accountApproved,
        EVENT_TYPES.accountRejected,
      ]);
      expect(res.rows[0]?.payload).toEqual({ actor: fixture('9'), target: fixture('1') });
    });
  });

  it('gives a tenant role no read of account_status', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(c, 'SELECT 1 FROM registry.account_status', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
