import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_SQL = readFileSync(
  resolve(migrationsDir, '0125_brain_thresholds_links.sql'),
  'utf8',
);
const PG_CHECK_VIOLATION = '23514';
const PG_UNIQUE_VIOLATION = '23505';
const ROW_ID = fixture('R1');

const THRESHOLD_SQL = `INSERT INTO brain.threshold (user_id, name, value, floor, ceiling)
  VALUES ($1, $2, $3, 0.1, 0.9)`;
const CHANGE_SQL = `INSERT INTO brain.threshold_change (id, user_id, name, old_value, new_value, reason, kind)
  VALUES ($1, $2, 'serve', 0.5, 0.6, 'tuned', $3)`;
const LINK_SQL = `INSERT INTO brain.lesson_link (id, user_id, fix, error_class, member_lessons)
  VALUES ($1, $2, $3::jsonb, 'exit:128', ARRAY['a'])`;

const TABLE_INSERTS: readonly { table: string; sql: string; params: (u: string) => unknown[] }[] = [
  { table: 'brain.threshold', sql: THRESHOLD_SQL, params: (u) => [u, 'serve', 0.5] },
  { table: 'brain.threshold_change', sql: CHANGE_SQL, params: (u) => [ROW_ID, u, 'tuned'] },
  { table: 'brain.lesson_link', sql: LINK_SQL, params: (u) => [ROW_ID, u, '{"a":1}'] },
];

describe.skipIf(!dbUrl)('0125_brain_thresholds_links (integration)', () => {
  it('re-applies as a no-op', async () => {
    await migrate(dbUrl);
    expect(await migrate(dbUrl)).toEqual([]);
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);
    });
  });

  it('isolates all three tables per tenant and refuses another tenant row', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE brain_writer');
      for (const t of TABLE_INSERTS) await c.query(t.sql, t.params(A));
      await asTenant(c, B);
      for (const t of TABLE_INSERTS) {
        const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.table}`);
        expect(res.rows[0]?.n, t.table).toBe(0);
        expect((await c.query(`DELETE FROM ${t.table}`)).rowCount, t.table).toBe(0);
        await expectDenied(c, t.sql, t.params(A), PG_INSUFFICIENT_PRIVILEGE);
      }
      await asTenant(c, A);
      for (const t of TABLE_INSERTS) {
        const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.table}`);
        expect(res.rows[0]?.n, t.table).toBe(1);
      }
    });
  });

  it('rejects a value outside floor and ceiling, and a bad change kind', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await expectDenied(c, THRESHOLD_SQL, [A, 'low', 0.05], PG_CHECK_VIOLATION);
      await expectDenied(c, THRESHOLD_SQL, [A, 'high', 0.95], PG_CHECK_VIOLATION);
      await c.query(THRESHOLD_SQL, [A, 'edge', 0.9]);
      await expectDenied(c, THRESHOLD_SQL, [A, 'edge', 0.5], PG_UNIQUE_VIOLATION);
      await expectDenied(c, CHANGE_SQL, [ROW_ID, A, 'deleted'], PG_CHECK_VIOLATION);
    });
  });

  it('keeps one link per user, fix and error class', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(LINK_SQL, [ROW_ID, A, '{"a":1}']);
      await expectDenied(c, LINK_SQL, [fixture('R2'), A, '{"a":1}'], PG_UNIQUE_VIOLATION);
      await c.query(LINK_SQL, [fixture('R3'), A, '{"a":2}']);
    });
  });

  it('lets brain_writer write and update, and denies another role', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE brain_writer');
      await c.query(THRESHOLD_SQL, [A, 'serve', 0.5]);
      expect((await c.query('UPDATE brain.threshold SET locked = true')).rowCount).toBe(1);
      expect((await c.query('DELETE FROM brain.threshold')).rowCount).toBe(1);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE memory_engine_writer');
      await expectDenied(c, THRESHOLD_SQL, [A, 'serve', 0.5], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
