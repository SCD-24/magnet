import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, inTx, reapplyMigrationSql } from './__fixtures__/db.js';

const MIGRATION_FILE = '0117_listed_connectors.sql';

describe.skipIf(!dbUrl)('mcp_server listing columns (0117, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('adds nullable listed_id and listed_revision as text', async () => {
    await inTx(async (c) => {
      const res = await c.query<{ column_name: string; is_nullable: string; data_type: string }>(
        `SELECT column_name, is_nullable, data_type FROM information_schema.columns
         WHERE table_schema = 'tools' AND table_name = 'mcp_server' AND column_name = ANY($1)`,
        [['listed_id', 'listed_revision']],
      );
      expect(res.rows.map((r) => r.column_name).sort()).toEqual(['listed_id', 'listed_revision']);
      for (const row of res.rows) {
        expect(row).toMatchObject({ is_nullable: 'YES', data_type: 'text' });
      }
    });
  });
});
