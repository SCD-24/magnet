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
  fixture,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrationsDir } from './migrate.js';

const PG_NOT_NULL_VIOLATION = '23502';
const migrationSql = (): string =>
  readFileSync(resolve(migrationsDir, '0021_approval_status_not_null.sql'), 'utf8');

const INSERT_DEFAULTED = `INSERT INTO policy.approval (id, user_id, action_hash, risk_class)
  VALUES ($1, $2, '\\x00', 'low')`;
const INSERT_NULL_STATUS = `INSERT INTO policy.approval (id, user_id, status, action_hash, risk_class)
  VALUES ($1, $2, NULL, '\\x00', 'low')`;

async function visibleAs(
  c: pg.Client,
  user: string,
): Promise<{ id: string; status: string | null }[]> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE platform_api_reader');
  try {
    const res = await c.query<{ id: string; status: string | null }>(
      'SELECT id, status FROM policy.approval ORDER BY id',
    );
    return res.rows;
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('policy.approval.status hardening (0021, requires DATABASE_URL)', () => {
  it('defaults status to pending when omitted', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(INSERT_DEFAULTED, [fixture('1'), A]);
      const res = await c.query<{ status: string }>(
        'SELECT status FROM policy.approval WHERE id = $1',
        [fixture('1')],
      );
      expect(res.rows).toEqual([{ status: 'pending' }]);
    });
  });

  it('rejects an explicit NULL status', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await expectDenied(c, INSERT_NULL_STATUS, [fixture('1'), A], PG_NOT_NULL_VIOLATION);
    });
  });

  it('backfills NULL-status rows, restores NOT NULL, FORCE RLS and a validated CHECK', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query('ALTER TABLE policy.approval ALTER COLUMN status DROP NOT NULL');
      await c.query(INSERT_NULL_STATUS, [fixture('1'), A]);
      await asTenant(c, B);
      await c.query(INSERT_NULL_STATUS, [fixture('2'), B]);
      await reapplyMigrationSql(c, migrationSql());

      expect(await visibleAs(c, A)).toEqual([{ id: fixture('1'), status: 'pending' }]);
      expect(await visibleAs(c, B)).toEqual([{ id: fixture('2'), status: 'pending' }]);

      const col = await c.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_schema = 'policy' AND table_name = 'approval' AND column_name = 'status'`,
      );
      expect(col.rows).toEqual([{ is_nullable: 'NO' }]);
      const force = await c.query<{ relforcerowsecurity: boolean }>(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'policy.approval'::regclass",
      );
      expect(force.rows).toEqual([{ relforcerowsecurity: true }]);
      const check = await c.query<{ convalidated: boolean }>(
        `SELECT convalidated FROM pg_constraint
         WHERE conname = 'approval_status_check' AND conrelid = 'policy.approval'::regclass`,
      );
      expect(check.rows).toEqual([{ convalidated: true }]);
    });
  });

  it('keeps tenant isolation for defaulted approvals', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(INSERT_DEFAULTED, [fixture('1'), A]);
      await asTenant(c, B);
      await c.query(INSERT_DEFAULTED, [fixture('2'), B]);
      expect(await visibleAs(c, B)).toEqual([{ id: fixture('2'), status: 'pending' }]);
      expect(await visibleAs(c, A)).toEqual([{ id: fixture('1'), status: 'pending' }]);
    });
  });
});
