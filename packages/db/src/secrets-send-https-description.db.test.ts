import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, migrationsDir, MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl } from './__fixtures__/db.js';

/** 0325 follows 0323 (the https-only url text); 0336 then moves the texts to the window rule and 0337 the only_this_agent text. The row ends equal to the contract. */
const MIGRATION_FILES = [
  '0323_secrets_send_action.sql',
  '0325_secrets_send_https_description.sql',
  '0336_secrets_window_rule_text.sql',
  '0337_secrets_no_ticks_no_agents.sql',
];
const SYSTEM_USER = '00000000000000000000000000';
const OLD_TEXT = "Absolute http or https URL on the secret's host.";
const NEW_TEXT = "Absolute https URL (port 443) on the secret's host.";
const ROW = `SELECT description, schema, risk_classes FROM tools.tool_version
  WHERE tool_id = 'secrets' AND version = 1 AND user_id IS NULL`;

describe.skipIf(!dbUrl)(
  'secrets send url description migration 0325 (integration, Refs #45)',
  () => {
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

    async function reapply(): Promise<void> {
      for (const file of MIGRATION_FILES) {
        await c.query(readFileSync(resolve(migrationsDir, file), 'utf8'));
      }
    }

    it('leaves the secrets row equal to the contract, with the https-only url text', async () => {
      const rows = (await c.query(ROW)).rows;
      expect(rows).toEqual(expected());
      expect(JSON.stringify(rows[0].schema)).toContain(NEW_TEXT);
      expect(JSON.stringify(rows[0].schema)).not.toContain(OLD_TEXT);
    });

    it('repairs a row that still has the 0323 text, and a second run changes nothing', async () => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        await c.query('ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY');
        await c.query('ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable');
        await c.query("SELECT set_config('app.user_id', $1, true)", [SYSTEM_USER]);
        await c.query(
          `UPDATE tools.tool_version
         SET schema = replace(schema::text, $1, $2)::jsonb
         WHERE tool_id = 'secrets' AND version = 1 AND user_id IS NULL`,
          [NEW_TEXT, OLD_TEXT],
        );
        await c.query('ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable');
        await c.query('ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY');
        expect(JSON.stringify((await c.query(ROW)).rows[0].schema)).toContain(OLD_TEXT);
        await reapply();
        const first = await c.query(ROW);
        expect(first.rows).toEqual(expected());
        await reapply();
        expect((await c.query(ROW)).rows).toEqual(first.rows);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  },
);
