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
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0119_brain_paused_group.sql'), 'utf8');
const PG_CHECK_VIOLATION = '23514';
const INSERT_SQL = 'INSERT INTO brain.paused_group (user_id, kind, name) VALUES ($1, $2, $3)';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM brain.paused_group';

describe.skipIf(!dbUrl)('0119_brain_paused_group (integration)', () => {
  it('re-applies as a no-op', async () => {
    await migrate(dbUrl);
    expect(await migrate(dbUrl)).toEqual([]);
    await inTx(async (c) => {
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);
    });
  });

  it('isolates rows per tenant and refuses a row for another user', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE brain_writer');
      await c.query(INSERT_SQL, [A, 'tool', 'shell']);
      await asTenant(c, B);
      expect((await c.query<{ n: number }>(COUNT_SQL)).rows[0]?.n).toBe(0);
      expect((await c.query('DELETE FROM brain.paused_group')).rowCount).toBe(0);
      await expectDenied(c, INSERT_SQL, [A, 'tool', 'git'], PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, A);
      expect((await c.query<{ n: number }>(COUNT_SQL)).rows[0]?.n).toBe(1);
    });
  });

  it('accepts tool and program and rejects any other kind', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(INSERT_SQL, [A, 'tool', 'shell']);
      await c.query(INSERT_SQL, [A, 'program', 'git']);
      await expectDenied(c, INSERT_SQL, [A, 'subcommand', 'git'], PG_CHECK_VIOLATION);
      await expectDenied(c, INSERT_SQL, [A, 'tool', 'shell'], '23505');
    });
  });

  it('starts paused and lets brain_writer select, insert, resume and delete', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE brain_writer');
      await c.query(INSERT_SQL, [A, 'program', 'git']);
      const row = await c.query('SELECT paused, learn_from FROM brain.paused_group');
      expect(row.rows).toEqual([{ paused: true, learn_from: null }]);
      const resume = 'UPDATE brain.paused_group SET paused = false, learn_from = now()';
      expect((await c.query(resume)).rowCount).toBe(1);
      expect((await c.query<{ n: number }>(COUNT_SQL)).rows[0]?.n).toBe(1);
      expect((await c.query('DELETE FROM brain.paused_group')).rowCount).toBe(1);
    });
  });
});
