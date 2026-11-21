import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const FILE = '0126_skill_versions.sql';
const PG_CHECK_VIOLATION = '23514';
const WRITER = 'platform_api_skills';
const READERS = ['agent_worker_skills', 'runtime_service'] as const;
const SKILL_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, false, 'Name', 'Description', 'Do the thing')`;
const VERSION_SQL = `INSERT INTO runtime.skill_version (id, user_id, key, version, instructions, origin)
  VALUES ($1, $2, $3, $4, 'text', $5)`;
const COUNT_SQL = 'SELECT count(*)::int AS n FROM runtime.skill_version WHERE user_id = $1';

const asRole = (c: pg.Client, role: string): Promise<unknown> => c.query(`SET LOCAL ROLE ${role}`);

/** Insert a version row as the Platform API role for tenant `user`. */
async function insertVersion(
  c: pg.Client,
  user: string,
  key: string,
  version: number,
  origin = 'user',
): Promise<void> {
  await c.query(VERSION_SQL, [randomUlid(), user, key, version, origin]);
}

describe.skipIf(!dbUrl)('runtime.skill_version (0126, integration)', () => {
  it('isolates rows per tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      await insertVersion(c, A, 'k', 1);
      await expectDenied(
        c,
        VERSION_SQL,
        [randomUlid(), B, 'k', 1, 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await asTenant(c, B);
      expect((await c.query<{ n: number }>(COUNT_SQL, [A])).rows[0]?.n).toBe(0);
    });
  });

  it('is append-only: platform_api_skills cannot UPDATE or DELETE', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      await insertVersion(c, A, 'k', 1);
      await expectDenied(
        c,
        "UPDATE runtime.skill_version SET instructions = 'x' WHERE user_id = $1",
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM runtime.skill_version WHERE user_id = $1',
        [A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it.each(READERS)('%s can read but not write', async (role) => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      await insertVersion(c, A, 'k', 1);
      await c.query('RESET ROLE');
      await asRole(c, role);
      expect((await c.query<{ n: number }>(COUNT_SQL, [A])).rows[0]?.n).toBe(1);
      await expectDenied(
        c,
        VERSION_SQL,
        [randomUlid(), A, 'k', 2, 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('backfills one version-1 user row per existing skill, idempotently', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query(SKILL_SQL, [A, 'my-skill']);
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const rows = await c.query<{ version: number; origin: string; instructions: string }>(
        'SELECT version, origin, instructions FROM runtime.skill_version WHERE user_id = $1 AND key = $2',
        [A, 'my-skill'],
      );
      expect(rows.rows).toEqual([{ version: 1, origin: 'user', instructions: 'Do the thing' }]);
    });
  });

  it('keeps (user_id, key, version) unique and restricts origin', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await asRole(c, WRITER);
      await insertVersion(c, A, 'k', 1);
      await expectDenied(c, VERSION_SQL, [randomUlid(), A, 'k', 1, 'user'], PG_UNIQUE_VIOLATION);
      await expectDenied(c, VERSION_SQL, [randomUlid(), A, 'k', 2, 'bogus'], PG_CHECK_VIOLATION);
      await insertVersion(c, A, 'k', 2, 'rollback');
    });
  });

  it('re-applies as a no-op', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      const count = async (): Promise<number> =>
        (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM runtime.skill_version'))
          .rows[0]?.n ?? -1;
      const before = await count();
      await reapplyMigrationSql(c, sql);
      expect(await count()).toBe(before);
    });
  });
});
