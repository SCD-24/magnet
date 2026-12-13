import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir, MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

/** 0336 sets the rule text; 0337 then moves one string of the request schema (only_this_agent). The row ends equal to the contract. */
const MIGRATIONS = ['0336_secrets_window_rule_text.sql', '0337_secrets_no_ticks_no_agents.sql'];
const SYSTEM_USER = '00000000000000000000000000';
const ROW = `SELECT description, schema, risk_classes FROM tools.tool_version
  WHERE tool_id = 'secrets' AND version = 1 AND user_id IS NULL`;
const FORCED = `SELECT relforcerowsecurity AS forced FROM pg_class
  WHERE oid = 'tools.tool_version'::regclass`;

describe.skipIf(!dbUrl)('secrets window rule text migration 0336 (integration, Refs #45)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  const expected = () => {
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'secrets');
    return [
      { description: seed?.description, schema: seed?.schema, risk_classes: seed?.riskClasses },
    ];
  };

  const reapply = async () => {
    for (const file of MIGRATIONS) {
      await c.query(readFileSync(resolve(migrationsDir, file), 'utf8'));
    }
  };

  it('leaves the secrets row equal to the contract, with the shared-computer rule text', async () => {
    const rows = (await c.query(ROW)).rows;
    expect(rows).toEqual(expected());
    expect(rows[0].description).toContain('On the shared computer a secret limited to you');
    expect(JSON.stringify(rows[0].schema)).toContain('exec with_secret');
    expect((await c.query(FORCED)).rows[0].forced).toBe(true);
  });

  it('repairs a row with the 0325 text, a second run changes nothing, FORCE is restored', async () => {
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
      await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
      await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
      await c.query(
        `UPDATE tools.tool_version SET description = 'old'
           WHERE tool_id = 'secrets' AND version = 1 AND user_id IS NULL`,
      );
      await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
      await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
      expect((await c.query(ROW)).rows[0].description).toBe('old');
      await reapply();
      const first = await c.query(ROW);
      expect(first.rows).toEqual(expected());
      await reapply();
      expect((await c.query(ROW)).rows).toEqual(first.rows);
      expect((await c.query(FORCED)).rows[0].forced).toBe(true);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
