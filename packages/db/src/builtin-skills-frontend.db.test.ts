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
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0221_dev_frontend_design_key.sql', import.meta.url),
  'utf8',
);
const KEY = 'dev-frontend-design';
const VERSION_SQL = `INSERT INTO runtime.skill_version (id, user_id, key, version, instructions, origin)
  VALUES ($1, $2, $3, 1, 'i', 'user')`;
const SETTING_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled)
  VALUES ($1, $2, $3, false)`;
const PROPOSAL_SQL = `INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name,
    description, instructions, from_outside_content)
  VALUES ($1, $2, $3, $4, $5, 'new', 'n', 'd', 'i', false)`;
const CUSTOM_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, false, 'n', 'd', 'i')`;
const SKILL_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, true, 'n', 'd', 'i')`;
/** The keys user A holds, per table. */
const KEYS_SQL = `SELECT 'user_skills' AS t, key FROM runtime.user_skills WHERE user_id = $1
  UNION ALL SELECT 'skill_version', key FROM runtime.skill_version WHERE user_id = $1
  UNION ALL SELECT 'skill_proposal', key FROM runtime.skill_proposal WHERE user_id = $1
  UNION ALL SELECT 'skill_setting', skill_key FROM runtime.skill_setting WHERE user_id = $1
  ORDER BY 1, 2`;
const TABLES = ['skill_proposal', 'skill_setting', 'skill_version', 'user_skills'];

/** The pre-0221 state: dev-frontend-design was a valid custom key, so the constraint omits it. */
async function beforeReservedKey(c: pg.Client): Promise<void> {
  await lockMigrationDdl(c);
  await c.query('ALTER TABLE runtime.user_skills DROP CONSTRAINT user_skills_builtin_keys');
  await asTenant(c, A);
}

/** One row keyed `key` in each dependent table. */
async function addDependents(c: pg.Client, key: string): Promise<void> {
  const agent = randomUlid();
  await c.query(VERSION_SQL, [randomUlid(), A, key]);
  await c.query(SETTING_SQL, [A, agent, key]);
  await c.query(PROPOSAL_SQL, [randomUlid(), A, agent, randomUlid(), key]);
}

/** `table:key` for every row of user A in the four tables. */
async function heldKeys(c: pg.Client): Promise<string[]> {
  const res = await c.query<{ t: string; key: string }>(KEYS_SQL, [A]);
  return res.rows.map((row) => `${row.t}:${row.key}`);
}

describe.skipIf(!dbUrl)(
  'reserved built-in skill key dev-frontend-design (0221, integration)',
  () => {
    it('accepts it as a built-in key and refuses a custom row keyed like it', async () => {
      await inTx(async (c) => {
        await lockMigrationDdl(c);
        await asTenant(c, A);
        await c.query(SKILL_SQL, [A, KEY]);
        await c.query('DELETE FROM runtime.user_skills WHERE user_id = $1 AND key = $2', [A, KEY]);
        await expectDenied(c, CUSTOM_SQL, [A, KEY], PG_CHECK_VIOLATION);
      });
    });

    it('renames a custom dev-frontend-design with its rows in the three dependent tables', async () => {
      await inTx(async (c) => {
        await beforeReservedKey(c);
        await c.query(CUSTOM_SQL, [A, KEY]);
        await addDependents(c, KEY);

        await reapplyMigrationSql(c, MIGRATION_SQL);

        expect(await heldKeys(c)).toEqual(TABLES.map((t) => `${t}:${KEY}-custom`));
      });
    });

    it('takes the next suffix when the user already has dev-frontend-design-custom', async () => {
      await inTx(async (c) => {
        await beforeReservedKey(c);
        await c.query(CUSTOM_SQL, [A, KEY]);
        await c.query(CUSTOM_SQL, [A, `${KEY}-custom`]);

        await reapplyMigrationSql(c, MIGRATION_SQL);

        expect(await heldKeys(c)).toEqual([
          `user_skills:${KEY}-custom`,
          `user_skills:${KEY}-custom-2`,
        ]);
      });
    });

    it('runs twice in one transaction and the second run changes nothing', async () => {
      await inTx(async (c) => {
        await beforeReservedKey(c);
        await c.query(CUSTOM_SQL, [A, KEY]);
        await addDependents(c, KEY);

        await reapplyMigrationSql(c, MIGRATION_SQL);
        const first = await heldKeys(c);
        await reapplyMigrationSql(c, MIGRATION_SQL);

        expect(await heldKeys(c)).toEqual(first);
        expect(first).toEqual(TABLES.map((t) => `${t}:${KEY}-custom`));
        await expectDenied(c, CUSTOM_SQL, [A, KEY], PG_CHECK_VIOLATION);
      });
    });
  },
);
