/**
 * The state of an account erasure request can only go pending to cancelled for the API role
 * (Refs #1430 E2 slice 1, infosec L1, migration 0312): the trigger refuses every other change of
 * `state`, so a defect cannot set 'running' or 'done' or reopen a cancelled request without the
 * step-up gate and the audit event. Straight against the table as `platform_api_erasure`.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env.DATABASE_URL;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const PG_CHECK_VIOLATION = '23514';
const CANCEL = "state = 'cancelled', cancelled_at = clock_timestamp()";

describe.skipIf(!databaseUrl)('erasure request state trigger (Refs #1430 E2s1, L1)', () => {
  let admin: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
  });
  afterAll(async () => {
    await admin?.end();
  });

  /** Runs `fn` in a rolled-back transaction as `role` under `user`, with one request in `state`. */
  async function withRequest<T>(
    state: 'pending' | 'cancelled',
    fn: (c: pg.PoolClient, user: string) => Promise<T>,
  ): Promise<T> {
    const user = ulid();
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await c.query(
        'INSERT INTO registry.erasure_request (id, user_id, reauth_at) VALUES ($1, $2, now())',
        [ulid(), user],
      );
      if (state === 'cancelled') {
        await c.query(`UPDATE registry.erasure_request SET ${CANCEL} WHERE user_id = $1`, [user]);
      }
      await c.query('SET LOCAL ROLE platform_api_erasure');
      return await fn(c, user);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  const update = (set: string) => `UPDATE registry.erasure_request SET ${set}`;

  it('refuses every state change of a pending request except to cancelled', async () => {
    for (const set of ["state = 'running'", "state = 'done'", "state = 'pending'"]) {
      await withRequest('pending', async (c) => {
        await expect(c.query(update(set)), set).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
          message: expect.stringContaining('pending to cancelled') as unknown,
        });
      });
    }
    // 'cancelled' without cancelled_at is the CHECK's, not the trigger's, to refuse.
    await withRequest('pending', async (c) => {
      await expect(c.query(update("state = 'cancelled'"))).rejects.toMatchObject({
        code: PG_CHECK_VIOLATION,
      });
    });
  });

  it('allows pending to cancelled, and a repeated cancel that changes nothing', async () => {
    await withRequest('pending', async (c) => {
      expect((await c.query(update(CANCEL))).rowCount).toBe(1);
    });
    await withRequest('cancelled', async (c) => {
      expect((await c.query(update("state = 'cancelled'"))).rowCount).toBe(1);
    });
  });

  it('refuses to reopen, advance or re-time a cancelled request', async () => {
    for (const set of [
      "state = 'pending', cancelled_at = NULL",
      "state = 'running', cancelled_at = NULL",
      "state = 'done', cancelled_at = NULL",
      "state = 'cancelled', cancelled_at = now() + interval '1 day'",
    ]) {
      await withRequest('cancelled', async (c) => {
        await expect(c.query(update(set)), set).rejects.toMatchObject({
          code: PG_INSUFFICIENT_PRIVILEGE,
        });
      });
    }
  });

  it('does not restrict the table owner (a later job role gets its own rules)', async () => {
    await withRequest('pending', async (c) => {
      await c.query('RESET ROLE');
      expect((await c.query(update("state = 'running'"))).rowCount).toBe(1);
    });
  });
});
