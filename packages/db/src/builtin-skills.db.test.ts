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
import { SETTING_MIGRATION_SQL, restoreSkillOptouts } from './__fixtures__/skill-optouts.js';

const PG_CHECK_VIOLATION = '23514';
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0129_builtin_skills_report_check.sql', import.meta.url),
  'utf8',
);
const BUILTIN_KEYS = [
  'install-non-debian-app',
  'share-screenshot-or-file',
  'web-research',
  'report-from-files',
  'check-before-done',
  'dev-workflow',
  'dev-after-pr',
  'dev-setup',
  'dev-map',
  'dev-plan',
  'dev-implement',
  'dev-tests',
  'dev-review',
  'dev-debug',
  'dev-standards',
  'dev-test-health',
];
const DEV_PLAN = 'dev-plan';
const VERSION_SQL = `INSERT INTO runtime.skill_version (id, user_id, key, version, instructions, origin)
  VALUES ($1, $2, $3, 1, 'i', 'user')`;
const OPTOUT_SQL =
  'INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key) VALUES ($1, $2, $3)';
const PROPOSAL_SQL = `INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name,
    description, instructions, from_outside_content)
  VALUES ($1, $2, $3, $4, $5, 'new', 'n', 'd', 'i', false)`;
/** The keys user A holds, per table. */
const KEYS_SQL = `SELECT 'user_skills' AS t, key FROM runtime.user_skills WHERE user_id = $1
  UNION ALL SELECT 'skill_version', key FROM runtime.skill_version WHERE user_id = $1
  UNION ALL SELECT 'skill_proposal', key FROM runtime.skill_proposal WHERE user_id = $1
  UNION ALL SELECT 'agent_skill_optouts', skill_key FROM runtime.agent_skill_optouts WHERE user_id = $1
  UNION ALL SELECT 'skill_setting', skill_key FROM runtime.skill_setting WHERE user_id = $1
  ORDER BY 1, 2`;
const TABLES = [
  'agent_skill_optouts',
  'skill_proposal',
  'skill_setting',
  'skill_version',
  'user_skills',
];

/** The pre-0175 state: the dev-* keys were valid custom keys, so the constraint is absent. */
async function beforeReservedKeys(c: pg.Client): Promise<void> {
  await lockMigrationDdl(c);
  await restoreSkillOptouts(c);
  await c.query('ALTER TABLE runtime.user_skills DROP CONSTRAINT user_skills_builtin_keys');
  await asTenant(c, A);
}

/** One row keyed `key` in each dependent table; the opt-out insert mirrors into skill_setting. */
async function addDependents(c: pg.Client, key: string): Promise<void> {
  const agent = randomUlid();
  await c.query(VERSION_SQL, [randomUlid(), A, key]);
  await c.query(OPTOUT_SQL, [A, agent, key]);
  await c.query(PROPOSAL_SQL, [randomUlid(), A, agent, randomUlid(), key]);
}

/** `table:key` for every row of user A in the five tables. */
async function heldKeys(c: pg.Client): Promise<string[]> {
  const res = await c.query<{ t: string; key: string }>(KEYS_SQL, [A]);
  return res.rows.map((row) => `${row.t}:${row.key}`);
}
const CUSTOM_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, false, 'n', 'd', 'i')`;
const SKILL_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, true, 'n', 'd', 'i')`;

describe.skipIf(!dbUrl)('runtime.user_skills built-in key check (0129, integration)', () => {
  it('accepts report-from-files as a built-in key and rejects an unknown one', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query(SKILL_SQL, [A, 'report-from-files']);
      await c.query(SKILL_SQL, [A, 'check-before-done']);
      await expectDenied(c, SKILL_SQL, [A, 'not-a-builtin'], PG_CHECK_VIOLATION);
    });
  });

  it('renames a custom row keyed like a new built-in, with its dependent rows', async () => {
    await inTx(async (c) => {
      const agent = randomUlid();
      const key = 'check-before-done';
      // The pre-0129 state: the new keys were valid custom keys, so the constraint is absent.
      await lockMigrationDdl(c);
      await restoreSkillOptouts(c);
      await c.query('ALTER TABLE runtime.user_skills DROP CONSTRAINT user_skills_builtin_keys');
      await asTenant(c, A);
      await c.query(CUSTOM_SQL, [A, key]);
      await c.query(
        `INSERT INTO runtime.skill_version (id, user_id, key, version, instructions, origin)
         VALUES ($1, $2, $3, 1, 'i', 'user')`,
        [randomUlid(), A, key],
      );
      await c.query(
        'INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key) VALUES ($1, $2, $3)',
        [A, agent, key],
      );
      await c.query(
        `INSERT INTO runtime.skill_proposal (id, user_id, agent_id, task_id, key, kind, name,
           description, instructions, from_outside_content)
         VALUES ($1, $2, $3, $4, $5, 'new', 'n', 'd', 'i', false)`,
        [randomUlid(), A, agent, randomUlid(), key],
      );

      await reapplyMigrationSql(c, MIGRATION_SQL);

      const renamed = `${key}-custom`;
      const keys = async (sql: string): Promise<unknown[][]> =>
        (await c.query({ text: sql, values: [A], rowMode: 'array' })).rows;
      expect(
        await keys('SELECT key, builtin FROM runtime.user_skills WHERE user_id = $1 ORDER BY key'),
      ).toEqual([[renamed, false]]);
      expect(await keys('SELECT key FROM runtime.skill_version WHERE user_id = $1')).toEqual([
        [renamed],
      ]);
      expect(
        await keys('SELECT skill_key FROM runtime.agent_skill_optouts WHERE user_id = $1'),
      ).toEqual([[renamed]]);
      expect(await keys('SELECT key FROM runtime.skill_proposal WHERE user_id = $1')).toEqual([
        [renamed],
      ]);
    });
  });
});

describe.skipIf(!dbUrl)('reserved built-in skill keys (0175, integration)', () => {
  it('accepts all sixteen keys as built-in and refuses a custom row keyed like one', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      for (const key of BUILTIN_KEYS) {
        await c.query(SKILL_SQL, [A, key]);
      }
      await c.query('DELETE FROM runtime.user_skills WHERE user_id = $1 AND key = $2', [
        A,
        DEV_PLAN,
      ]);
      await expectDenied(c, CUSTOM_SQL, [A, DEV_PLAN], PG_CHECK_VIOLATION);
    });
  });

  it('renames a custom dev-plan with its rows in the four dependent tables', async () => {
    await inTx(async (c) => {
      await beforeReservedKeys(c);
      await c.query(CUSTOM_SQL, [A, DEV_PLAN]);
      await addDependents(c, DEV_PLAN);

      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual(TABLES.map((t) => `${t}:dev-plan-custom`));
    });
  });

  it('takes the next suffix when the user already has dev-plan-custom', async () => {
    await inTx(async (c) => {
      await beforeReservedKeys(c);
      await c.query(CUSTOM_SQL, [A, DEV_PLAN]);
      await c.query(CUSTOM_SQL, [A, 'dev-plan-custom']);

      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual([
        'user_skills:dev-plan-custom',
        'user_skills:dev-plan-custom-2',
      ]);
    });
  });

  it('skips a suffix held only by the history of a deleted custom skill', async () => {
    await inTx(async (c) => {
      await beforeReservedKeys(c);
      await c.query(CUSTOM_SQL, [A, DEV_PLAN]);
      await c.query(VERSION_SQL, [randomUlid(), A, 'dev-plan-custom']);

      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual([
        'skill_version:dev-plan-custom',
        'user_skills:dev-plan-custom-2',
      ]);
    });
  });

  it('renames skill_version history keyed dev-plan that has no user_skills row', async () => {
    await inTx(async (c) => {
      await beforeReservedKeys(c);
      await c.query(VERSION_SQL, [randomUlid(), A, DEV_PLAN]);

      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual(['skill_version:dev-plan-custom']);
    });
  });

  it('runs twice in one transaction and the second run changes nothing', async () => {
    await inTx(async (c) => {
      await beforeReservedKeys(c);
      await c.query(CUSTOM_SQL, [A, DEV_PLAN]);
      await addDependents(c, DEV_PLAN);

      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);
      const first = await heldKeys(c);
      await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual(first);
      expect(first).toEqual(TABLES.map((t) => `${t}:dev-plan-custom`));
      await expectDenied(c, CUSTOM_SQL, [A, DEV_PLAN], PG_CHECK_VIOLATION);
    });
  });
});
