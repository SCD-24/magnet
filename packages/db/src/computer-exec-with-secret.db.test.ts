import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir, MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

const MIGRATION = '0334_computer_exec_with_secret.sql';
const SYSTEM_USER = '00000000000000000000000000';
const ROW = `SELECT description, schema, risk_classes FROM tools.tool_version
  WHERE tool_id = 'computer' AND version = 1 AND user_id IS NULL`;
const FORCED = `SELECT relforcerowsecurity AS forced FROM pg_class
  WHERE oid = 'tools.tool_version'::regclass`;

type ExecSchema = { input_schema: { properties: Record<string, unknown>; required: string[] } };
const execOf = (schema: unknown) =>
  (schema as { actions: Record<string, ExecSchema> }).actions.exec as ExecSchema;

describe.skipIf(!dbUrl)('computer exec with_secret migration 0334 (integration, Refs #45)', () => {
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
    const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'computer');
    return [
      { description: seed?.description, schema: seed?.schema, risk_classes: seed?.riskClasses },
    ];
  };

  const reapply = async () => c.query(readFileSync(resolve(migrationsDir, MIGRATION), 'utf8'));

  it('leaves the computer row equal to the contract, with an optional with_secret on exec', async () => {
    const rows = (await c.query(ROW)).rows;
    expect(rows).toEqual(expected());
    const exec = execOf(rows[0].schema);
    expect(exec.input_schema.properties).toHaveProperty('with_secret');
    expect(exec.input_schema.required).not.toContain('with_secret');
    expect((await c.query(FORCED)).rows[0].forced).toBe(true);
  });

  it('repairs a row without with_secret, a second run changes nothing, FORCE is restored', async () => {
    await c.query('BEGIN');
    try {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
      await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
      await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
      await c.query(
        `UPDATE tools.tool_version
           SET schema = schema #- '{actions,exec,input_schema,properties,with_secret}'
           WHERE tool_id = 'computer' AND version = 1 AND user_id IS NULL`,
      );
      await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
      await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
      const old = (await c.query(ROW)).rows[0];
      expect(execOf(old.schema).input_schema.properties).not.toHaveProperty('with_secret');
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
