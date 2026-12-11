import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_CHECK_VIOLATION,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import { migrationsDir } from './migrate.js';

const MIGRATION = '0331_user_secret_host_generation.sql';
const HOST = 'api.example.com';
const SEED =
  'INSERT INTO runtime.user_secret_host_generation (user_id, host, generation) VALUES ($1, $2, $3)';

/** Counts the rows of `user` as the table owner under that user. */
async function count(c: pg.Client, user: string): Promise<number> {
  await asRole(c, 'runtime_owner', user);
  const res = await c.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM runtime.user_secret_host_generation WHERE user_id = $1',
    [user],
  );
  return res.rows[0]?.n ?? -1;
}

describe.skipIf(!dbUrl)('user secret host generation, migration 0331 (integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('lets the secrets writer insert and update its own tenant’s counter, never delete', async () => {
    await planTx(async (c) => {
      await asRole(c, 'platform_api_secrets', A);
      await c.query(SEED, [A, HOST, '5']);
      await expectDenied(c, SEED, [A, HOST, '6'], PG_UNIQUE_VIOLATION);
      await c.query(
        'UPDATE runtime.user_secret_host_generation SET generation = 9 WHERE user_id = $1',
        [A],
      );
      await expectDenied(
        c,
        'DELETE FROM runtime.user_secret_host_generation WHERE user_id = $1',
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('keeps one tenant out of another’s counters, and the generation above zero', async () => {
    await planTx(async (c) => {
      await asRole(c, 'platform_api_secrets', A);
      await expectDenied(c, SEED, [B, HOST, '5'], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, SEED, [A, HOST, '0'], PG_CHECK_VIOLATION);
      await c.query(SEED, [A, HOST, '5']);
      await asRole(c, 'platform_api_secrets', B);
      const rows = await c.query('SELECT 1 FROM runtime.user_secret_host_generation');
      expect(rows.rowCount).toBe(0);
    });
  });

  it('gives no other service role access', async () => {
    await planTx(async (c) => {
      for (const role of ['agent_worker_secrets', 'runtime_service', 'policy_owner']) {
        await asRole(c, role, A);
        await expectDenied(
          c,
          'SELECT 1 FROM runtime.user_secret_host_generation',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('removes a deleted user’s counters, and no other user’s', async () => {
    await planTx(async (c) => {
      for (const id of [A, B]) {
        await asTenant(c, id);
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `g-${id}`,
        ]);
        await asRole(c, 'platform_api_secrets', id);
        await c.query(SEED, [id, HOST, '5']);
        await c.query('RESET ROLE');
      }
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      expect(await count(c, A)).toBe(0);
      expect(await count(c, B)).toBe(1);
    });
  });
});
