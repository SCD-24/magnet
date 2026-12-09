import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION = '0325_policy_reads_user_secret_id.sql';

describe.skipIf(!dbUrl)('policy_owner reads user_secret.id, migration 0325 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  it('lets the Guard read id by name, and still no secret write or other column', async () => {
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const seeded = await c.query<{ id: string }>(
        `INSERT INTO runtime.user_secret (user_id, name, host, scheme)
         VALUES ($1, 'github', 'github.example.com', 'bearer') RETURNING id`,
        [A],
      );
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      const read = await c.query("SELECT id FROM runtime.user_secret WHERE name = 'github'");
      expect(read.rows).toEqual([{ id: seeded.rows[0]?.id }]);
      await expectDenied(
        c,
        'SELECT created_at FROM runtime.user_secret',
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        "UPDATE runtime.user_secret SET status = 'set'",
        [],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('applies twice with no change', async () => {
    const sql = await readFile(resolve(migrationsDir, MIGRATION), 'utf8');
    await reapplyMigrationSql(c, sql);
    await reapplyMigrationSql(c, sql);
  });
});
