import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const MAX = 500;
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0258_skill_description_max.sql', import.meta.url),
  'utf8',
);
const CUSTOM_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, false, 'n', $3, 'i')`;
const PROPOSAL_SQL = `INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name,
    description, instructions, from_outside_content)
  VALUES ($1, $2, $3, $4, $5, 'new', 'n', $6, 'i', false)`;
/** Every CHECK constraint of one table that mentions `description`. */
const CHECKS_SQL = `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
  WHERE contype = 'c' AND conrelid = $1::regclass
    AND pg_get_constraintdef(oid) LIKE '%description%'
  ORDER BY conname`;
const SKILLS_ROW_SQL = `SELECT schema, risk_classes, description FROM tools.tool_version
  WHERE tool_id = 'skills' AND version = 1 AND user_id IS NULL`;
const TABLES = ['user_skills', 'skill_proposal'] as const;

type Table = (typeof TABLES)[number];

/** The insert of one row of user A with `description`, per table. */
const INSERTS: Record<Table, (description: string) => [string, unknown[]]> = {
  user_skills: (description) => [CUSTOM_SQL, [A, `k-${randomUlid().toLowerCase()}`, description]],
  skill_proposal: (description) => [
    PROPOSAL_SQL,
    [randomUlid(), A, randomUlid(), randomUlid(), 'k', description],
  ],
};

/** The description CHECK constraints of `runtime.<table>`, as Postgres prints them. */
async function descriptionChecks(c: pg.Client, table: Table): Promise<unknown[]> {
  const res = await c.query(CHECKS_SQL, [`runtime.${table}`]);
  return res.rows;
}

/** The seeded skills@1 row. */
async function skillsRow(c: pg.Client): Promise<unknown> {
  const res = await c.query(SKILLS_ROW_SQL);
  return res.rows[0];
}

/** The one description CHECK `table` must hold. */
const expectedCheck = (table: Table) => ({
  conname: `${table}_description_check`,
  def: `CHECK (((char_length(description) >= 1) AND (char_length(description) <= ${MAX})))`,
});

describe.skipIf(!dbUrl)('skill description cap (0258, integration)', () => {
  it.each(TABLES)('%s accepts 500 characters and refuses 501 and empty', async (table) => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query(...INSERTS[table]('d'.repeat(MAX)));
      for (const refused of ['d'.repeat(MAX + 1), '']) {
        await expectDenied(c, ...INSERTS[table](refused), PG_CHECK_VIOLATION);
      }
    });
  });

  it.each(TABLES)('%s holds exactly one description CHECK, 1 to 500', async (table) => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      expect(await descriptionChecks(c, table)).toEqual([expectedCheck(table)]);
    });
  });

  it('seeds the skills@1 propose description with maxLength 500', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      expect(await skillsRow(c)).toHaveProperty(
        'schema.actions.propose.input_schema.properties.description.maxLength',
        MAX,
      );
    });
  });

  it('re-applies twice in one transaction without changing constraints or the row', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const row = await skillsRow(c);

      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);

      for (const table of TABLES) {
        expect(await descriptionChecks(c, table)).toEqual([expectedCheck(table)]);
      }
      expect(await skillsRow(c)).toEqual(row);
    });
  });
});
