import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

const MIGRATION_FILE = '0092_files_pdf.sql';
const SEARCH_MIGRATION_FILE = '0128_files_search_edit.sql';
const SHARED_ROOT_MIGRATION_FILE = '0142_files_shared_root_text.sql';
const READ_PAGE_MIGRATION_FILE = '0168_files_read_page.sql';
const HOME_PATHS_MIGRATION_FILE = '0173_files_home_paths.sql';
const DESCRIPTIONS_MIGRATION_FILE = '0289_tool_descriptions_884.sql';
const ROOMS_WRITE_MIGRATION_FILE = '0319_files_tool_description.sql';
/** Advisory-lock key of migrate.ts, so a re-apply here never interleaves with a migrator. */
const MIGRATION_LOCK_KEY = 7_421_001;
const SYSTEM_USER = '00000000000000000000000000';
const STALE = 'stale';
const FILES_ROW = `SELECT schema, risk_classes, description FROM tools.tool_version
  WHERE tool_id = 'files' AND version = 1 AND user_id IS NULL`;

describe.skipIf(!dbUrl)('files pdf descriptions migration 0092 (integration)', () => {
  let c: pg.Client;
  const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'files');

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  /** Make the seeded row stale the way a database migrated up to 0091 has it, then re-apply. */
  async function staleThenReapply(): Promise<void> {
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
    await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
    await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
    await c.query(
      `UPDATE tools.tool_version SET description = $1,
         schema = jsonb_set(schema, '{actions,read,description}', to_jsonb($1::text))
       WHERE tool_id = 'files' AND version = 1 AND user_id IS NULL`,
      [STALE],
    );
    await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
    await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
    await reapplyMigrations();
  }

  /** 0092, 0128, 0142 and 0168 write their own snapshots; 0173, 0289 and 0319 then move the row to the current contract. */
  async function reapplyMigrations(): Promise<void> {
    const files = [MIGRATION_FILE, SEARCH_MIGRATION_FILE, SHARED_ROOT_MIGRATION_FILE];
    for (const file of [
      ...files,
      READ_PAGE_MIGRATION_FILE,
      HOME_PATHS_MIGRATION_FILE,
      DESCRIPTIONS_MIGRATION_FILE,
      ROOMS_WRITE_MIGRATION_FILE,
    ]) {
      await c.query(readFileSync(resolve(migrationsDir, file), 'utf8'));
    }
  }

  it('leaves the seeded row equal to the contract, with the PDF wording', async () => {
    const res = await c.query(FILES_ROW);
    expect(res.rows[0]).toEqual({
      schema: seed?.schema,
      risk_classes: seed?.riskClasses,
      description: seed?.description,
    });
    const actions = (seed?.schema as { actions: Record<string, { description: string }> }).actions;
    expect(actions['read']?.description).toContain('PDF');
    expect(actions['view']?.description).toContain('PDF');
  });

  it('rewrites a stale row to the contract and a second run changes nothing', async () => {
    await c.query('BEGIN');
    try {
      await staleThenReapply();
      const first = await c.query(FILES_ROW);
      expect(first.rows[0].description).not.toBe(STALE);
      expect(first.rows[0]).toEqual({
        schema: seed?.schema,
        risk_classes: seed?.riskClasses,
        description: seed?.description,
      });
      await reapplyMigrations();
      expect((await c.query(FILES_ROW)).rows).toEqual(first.rows);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
