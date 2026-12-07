import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir, MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

/** 0319 follows 0289: it moves the files row, which 0289 also writes, to the current contract. */
const MIGRATION_FILES = ['0289_tool_descriptions_884.sql', '0319_files_tool_description.sql'];
const SYSTEM_USER = '00000000000000000000000000';
const STALE = 'stale';
const ROWS = `SELECT tool_id, description, schema, risk_classes FROM tools.tool_version
  WHERE tool_id IN ('files', 'rooms') AND version = 1 AND user_id IS NULL ORDER BY tool_id`;

describe.skipIf(!dbUrl)('tool descriptions migration 0289 (integration, Refs #884)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  const expected = () =>
    ['files', 'rooms'].map((id) => {
      const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === id);
      return {
        tool_id: id,
        description: seed?.description,
        schema: seed?.schema,
        risk_classes: seed?.riskClasses,
      };
    });

  async function reapply(): Promise<void> {
    for (const file of MIGRATION_FILES) {
      await c.query(readFileSync(resolve(migrationsDir, file), 'utf8'));
    }
  }

  it('leaves the files and rooms rows equal to the contract', async () => {
    expect((await c.query(ROWS)).rows).toEqual(expected());
  });

  it('rewrites stale descriptions only, and a second run changes nothing', async () => {
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
      await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
      await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
      await c.query(
        `UPDATE tools.tool_version SET description = $1
         WHERE tool_id IN ('files', 'rooms') AND version = 1 AND user_id IS NULL`,
        [STALE],
      );
      await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
      await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
      await reapply();
      const first = await c.query(ROWS);
      expect(first.rows).toEqual(expected());
      await reapply();
      expect((await c.query(ROWS)).rows).toEqual(first.rows);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
