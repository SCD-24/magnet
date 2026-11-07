import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { A, B, asTenant, dbUrl, inTx, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';

const MIGRATION_FILE = '0118_connection_write_enabled.sql';
const INSERT_CONNECTION = `INSERT INTO tools.oauth_connection
  (id, user_id, provider, scopes, vault_ref, status) VALUES ($1, $2, 'github', ARRAY['repo'], 'vault://x', 'active')`;

/** Runs as tool_registry_service for `user` (RLS reads app.user_id). */
async function asRegistry(c: import('pg').Client, user: string): Promise<void> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE tool_registry_service');
}

describe.skipIf(!dbUrl)('oauth_connection write_enabled (0118, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('adds write_enabled as boolean NOT NULL DEFAULT false', async () => {
    await inTx(async (c) => {
      const res = await c.query(
        `SELECT is_nullable, data_type, column_default FROM information_schema.columns
         WHERE table_schema = 'tools' AND table_name = 'oauth_connection' AND column_name = 'write_enabled'`,
      );
      expect(res.rows).toEqual([
        { is_nullable: 'NO', data_type: 'boolean', column_default: 'false' },
      ]);
    });
  });

  it('defaults a new row to false and lets tool_registry_service update only its own', async () => {
    await inTx(async (c) => {
      const id = randomUlid();
      await asRegistry(c, A);
      await c.query(INSERT_CONNECTION, [id, A]);
      const read = 'SELECT write_enabled FROM tools.oauth_connection WHERE id = $1';
      expect((await c.query(read, [id])).rows).toEqual([{ write_enabled: false }]);
      const set = 'UPDATE tools.oauth_connection SET write_enabled = true WHERE id = $1';
      await asRegistry(c, B);
      expect((await c.query(set, [id])).rowCount).toBe(0);
      await asRegistry(c, A);
      expect((await c.query(set, [id])).rowCount).toBe(1);
      expect((await c.query(read, [id])).rows).toEqual([{ write_enabled: true }]);
    });
  });
});
