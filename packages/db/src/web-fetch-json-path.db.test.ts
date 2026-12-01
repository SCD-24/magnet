import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir, MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

const MIGRATION_FILE = '0290_web_fetch_json_path.sql';
const SYSTEM_USER = '00000000000000000000000000';
const ROW = `SELECT description, schema, risk_classes FROM tools.tool_version
  WHERE tool_id = 'web_fetch' AND version = 1 AND user_id IS NULL`;

describe.skipIf(!dbUrl)('web_fetch json_path migration 0290 (integration, Refs #884)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  const seed = () => FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'web_fetch');
  const expected = () => [
    { description: seed()?.description, schema: seed()?.schema, risk_classes: seed()?.riskClasses },
  ];

  async function reapply(): Promise<void> {
    await c.query(readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8'));
  }

  it('leaves the web_fetch row equal to the contract, with json_path in the schema', async () => {
    const rows = (await c.query(ROW)).rows;
    expect(rows).toEqual(expected());
    const actions = rows[0].schema.actions as Record<
      string,
      { input_schema: { properties: object } }
    >;
    expect(Object.keys(actions.fetch?.input_schema.properties ?? {})).toContain('json_path');
  });

  it('rewrites a stale schema only, and a second run changes nothing', async () => {
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
      await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
      await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
      await c.query(
        `UPDATE tools.tool_version SET schema = '{"stale":true}'::jsonb
         WHERE tool_id = 'web_fetch' AND version = 1 AND user_id IS NULL`,
      );
      await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
      await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
      await reapply();
      const first = await c.query(ROW);
      expect(first.rows).toEqual(expected());
      await reapply();
      expect((await c.query(ROW)).rows).toEqual(first.rows);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
