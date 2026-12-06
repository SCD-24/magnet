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
  randomUlid,
} from './__fixtures__/db.js';

const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8)';
const statusSql = 'SELECT registry.get_account_status($1) AS status';
const OPEN_STATES = ['pending', 'running'];
const CLOSED_STATES = ['cancelled', 'done'];

/** A user with an account_status row of `status` (registered pending, then set as the owner). */
async function seedUser(c: pg.Client, id: string, status: string): Promise<void> {
  await c.query('SET LOCAL ROLE registry_service');
  await c.query(ensure, [id, 'iss', `er-${id}`, `er${id.slice(-3)}`, null, false, null, false]);
  await c.query('RESET ROLE');
  await c.query('SET LOCAL ROLE registry_owner');
  await c.query('UPDATE registry.account_status SET status = $2 WHERE user_id = $1', [id, status]);
  await c.query('RESET ROLE');
}

/**
 * An erasure request in `state`: filed (and cancelled) as the role and tenant Platform API uses
 * (0310); running and done are set as the table owner, which the 0312 trigger does not restrict.
 */
async function seedRequest(c: pg.Client, userId: string, state: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, userId);
  await c.query('SET LOCAL ROLE platform_api_erasure');
  await c.query(
    'INSERT INTO registry.erasure_request (id, user_id, reauth_at) VALUES ($1, $2, now())',
    [randomUlid(), userId],
  );
  if (state === 'cancelled') {
    await c.query(
      "UPDATE registry.erasure_request SET state = 'cancelled', cancelled_at = now() WHERE user_id = $1",
      [userId],
    );
  } else if (state !== 'pending') {
    // The 0312 trigger lets platform_api_erasure go pending -> cancelled only; running and done
    // belong to the erasure worker, so the fixture moves them as the table owner (tenant kept).
    await c.query('RESET ROLE');
    await c.query('SET LOCAL ROLE registry_owner');
    await c.query('UPDATE registry.erasure_request SET state = $2 WHERE user_id = $1', [
      userId,
      state,
    ]);
  }
  await c.query('RESET ROLE');
}

/** The status registry.ensure_user returns for an existing user (what Platform API's gate reads). */
async function ensureStatusAs(c: pg.Client, userId: string): Promise<string> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE registry_service');
  const res = await c.query<{ status: string }>(ensure, [
    userId,
    'iss',
    `er-${userId}`,
    'ignored',
    null,
    false,
    null,
    false,
  ]);
  await c.query('RESET ROLE');
  return res.rows[0]?.status ?? '';
}

/** The status as the registry and the scheduler read it: no tenant context, their own roles. */
async function statusAs(c: pg.Client, role: string, userId: string): Promise<string> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query(`SET LOCAL ROLE ${role}`);
  const res = await c.query<{ status: string }>(statusSql, [userId]);
  await c.query('RESET ROLE');
  return res.rows[0]?.status ?? '';
}

describe.skipIf(!dbUrl)('get_account_status with an erasure request (0313) (integration)', () => {
  it.each(OPEN_STATES)(
    'an approved account with a %s request is erasure_pending, for both readers',
    async (state) => {
      await inTx(async (c) => {
        await seedUser(c, fixture('1'), 'approved');
        expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('approved');
        await seedRequest(c, fixture('1'), state);
        expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('erasure_pending');
        expect(await statusAs(c, 'scheduler_service', fixture('1'))).toBe('erasure_pending');
      });
    },
  );

  it.each(CLOSED_STATES)('a %s request leaves the account approved', async (state) => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedRequest(c, fixture('1'), state);
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('approved');
      expect(await statusAs(c, 'scheduler_service', fixture('1'))).toBe('approved');
    });
  });

  it('a cancel lifts the block at once, and a new request blocks again', async () => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedRequest(c, fixture('1'), 'pending');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('erasure_pending');
      await asTenant(c, fixture('1'));
      await c.query('SET LOCAL ROLE platform_api_erasure');
      await c.query(
        "UPDATE registry.erasure_request SET state = 'cancelled', cancelled_at = now() WHERE user_id = $1",
        [fixture('1')],
      );
      await c.query('RESET ROLE');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('approved');
      await asTenant(c, fixture('1'));
      await c.query('SET LOCAL ROLE platform_api_erasure');
      await c.query(
        'INSERT INTO registry.erasure_request (id, user_id, reauth_at) VALUES ($1, $2, now())',
        [randomUlid(), fixture('1')],
      );
      await c.query('RESET ROLE');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('erasure_pending');
    });
  });

  it.each(['rejected', 'suspended', 'pending'])(
    'a %s account keeps that status with an open request (precedence)',
    async (status) => {
      await inTx(async (c) => {
        await seedUser(c, fixture('1'), status);
        await seedRequest(c, fixture('1'), 'pending');
        expect(await statusAs(c, 'registry_service', fixture('1'))).toBe(status);
        expect(await statusAs(c, 'scheduler_service', fixture('1'))).toBe(status);
      });
    },
  );

  it('an unknown user stays pending, with or without a request', async () => {
    await inTx(async (c) => {
      expect(await statusAs(c, 'registry_service', fixture('F'))).toBe('pending');
      await seedRequest(c, fixture('F'), 'pending');
      expect(await statusAs(c, 'registry_service', fixture('F'))).toBe('pending');
    });
  });

  it("another user's request does not change this user's status", async () => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedUser(c, fixture('2'), 'approved');
      await seedRequest(c, fixture('2'), 'pending');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('approved');
      expect(await statusAs(c, 'registry_service', fixture('2'))).toBe('erasure_pending');
    });
  });

  it('the status is derived: account_status still holds approved, and an admin approve cannot lift it', async () => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedRequest(c, fixture('1'), 'running');
      await c.query('SET LOCAL ROLE registry_owner');
      const stored = await c.query(
        'SELECT status FROM registry.account_status WHERE user_id = $1',
        [fixture('1')],
      );
      expect(stored.rows[0]).toEqual({ status: 'approved' });
      await c.query('UPDATE registry.account_status SET status = $2 WHERE user_id = $1', [
        fixture('1'),
        'approved',
      ]);
      await c.query('RESET ROLE');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('erasure_pending');
    });
  });

  it('registry_service and scheduler_service still cannot read registry.erasure_request', async () => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedRequest(c, fixture('1'), 'pending');
      for (const role of ['registry_service', 'scheduler_service']) {
        await c.query('RESET ROLE');
        await asTenant(c, fixture('1'));
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(
          c,
          'SELECT 1 FROM registry.erasure_request',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('a tenant role still has no execute on get_account_status', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(c, statusSql, [fixture('1')], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it.each(OPEN_STATES)(
    'ensure_user answers erasure_pending for an approved account with a %s request (0314)',
    async (state) => {
      await inTx(async (c) => {
        await seedUser(c, fixture('1'), 'approved');
        await seedRequest(c, fixture('1'), state);
        expect(await ensureStatusAs(c, fixture('1'))).toBe('erasure_pending');
      });
    },
  );

  it.each([...CLOSED_STATES, 'none'])(
    'ensure_user keeps approved with a %s request (0314)',
    async (state) => {
      await inTx(async (c) => {
        await seedUser(c, fixture('1'), 'approved');
        if (state !== 'none') await seedRequest(c, fixture('1'), state);
        expect(await ensureStatusAs(c, fixture('1'))).toBe('approved');
      });
    },
  );

  it.each(['rejected', 'suspended', 'pending'])(
    'ensure_user keeps %s with an open request, and a new user is pending (0314)',
    async (status) => {
      await inTx(async (c) => {
        await seedUser(c, fixture('1'), status);
        await seedRequest(c, fixture('1'), 'pending');
        expect(await ensureStatusAs(c, fixture('1'))).toBe(status);
        const fresh = await c.query<{ status: string }>(ensure, [
          fixture('2'),
          'iss',
          `er-${fixture('2')}`,
          'newone',
          null,
          false,
          null,
          false,
        ]);
        expect(fresh.rows[0]?.status).toBe('pending');
      });
    },
  );

  it('ensure_user and get_account_status agree after a cancel', async () => {
    await inTx(async (c) => {
      await seedUser(c, fixture('1'), 'approved');
      await seedRequest(c, fixture('1'), 'pending');
      expect(await ensureStatusAs(c, fixture('1'))).toBe('erasure_pending');
      await asTenant(c, fixture('1'));
      await c.query('SET LOCAL ROLE platform_api_erasure');
      await c.query(
        "UPDATE registry.erasure_request SET state = 'cancelled', cancelled_at = now() WHERE user_id = $1",
        [fixture('1')],
      );
      await c.query('RESET ROLE');
      expect(await ensureStatusAs(c, fixture('1'))).toBe('approved');
      expect(await statusAs(c, 'registry_service', fixture('1'))).toBe('approved');
    });
  });
});
