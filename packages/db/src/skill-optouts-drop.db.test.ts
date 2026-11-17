import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { restoreSkillOptouts } from './__fixtures__/skill-optouts.js';

const WRITER = 'platform_api_skills';
const DEV_PLAN = 'dev-plan';
const MIGRATION_SQL = readFileSync(
  new URL('../../../db/migrations/0185_drop_skill_optouts.sql', import.meta.url),
  'utf8',
);
const SETTING_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
  VALUES ($1, $2, $3, $4, $5)`;
const OPTOUT_SQL =
  'INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key) VALUES ($1, $2, $3)';
const ROWS_SQL = `SELECT agent_id, skill_key, enabled, source FROM runtime.skill_setting
  WHERE user_id = $1 ORDER BY skill_key`;
/** What the catalog still holds of the opt-out table, its mirror function and its two triggers. */
const LEFT_SQL = `SELECT to_regclass('runtime.agent_skill_optouts') IS NOT NULL AS "table",
  (SELECT count(*)::int FROM pg_proc
    WHERE proname = 'mirror_skill_optout' AND pronamespace = 'runtime'::regnamespace) AS functions,
  (SELECT count(*)::int FROM pg_trigger
    WHERE tgname IN ('skill_optout_mirror_insert', 'skill_optout_mirror_delete')) AS triggers`;
const GONE = { table: false, functions: 0, triggers: 0 };

/** Whether the table exists, and how many mirror functions and triggers the catalog holds. */
async function left(c: pg.Client): Promise<unknown> {
  return (await c.query(LEFT_SQL)).rows[0];
}

/** User A's skill_setting rows as [agent_id, skill_key, enabled, source]. */
async function settings(c: pg.Client): Promise<unknown[][]> {
  return (await c.query({ text: ROWS_SQL, values: [A], rowMode: 'array' })).rows;
}

describe.skipIf(!dbUrl)('drop of runtime.agent_skill_optouts (0185, integration)', () => {
  it('leaves no table, mirror function or mirror trigger on the migrated database', async () => {
    await inTx(async (c) => {
      expect(await left(c)).toEqual(GONE);
    });
  });

  it('drops the table, triggers and function and copies no opt-out into skill_setting', async () => {
    await inTx(async (c) => {
      const agentX = randomUlid();
      const agentY = randomUlid();
      await restoreSkillOptouts(c);
      expect(await left(c)).toEqual({ table: true, functions: 1, triggers: 2 });
      await asTenant(c, A);
      await c.query(OPTOUT_SQL, [A, agentX, 'skill-x']);
      await c.query(OPTOUT_SQL, [A, agentY, 'skill-y']);
      // Skill Y was switched back on through skill_setting; its opt-out row is still there.
      await c.query('DELETE FROM runtime.skill_setting WHERE user_id = $1 AND skill_key = $2', [
        A,
        'skill-y',
      ]);
      expect(await settings(c)).toEqual([[agentX, 'skill-x', false, 'user']]);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await left(c)).toEqual(GONE);
      expect(await settings(c)).toEqual([[agentX, 'skill-x', false, 'user']]);
    });
  });

  it('keeps the key of a dev-plan setting that has no user_skills row', async () => {
    await inTx(async (c) => {
      const agent = randomUlid();
      await restoreSkillOptouts(c);
      await asTenant(c, A);
      await c.query(SETTING_SQL, [A, agent, DEV_PLAN, false, 'user']);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await settings(c)).toEqual([[agent, DEV_PLAN, false, 'user']]);
    });
  });

  it('runs twice in one transaction', async () => {
    await inTx(async (c) => {
      await restoreSkillOptouts(c);

      await reapplyMigrationSql(c, MIGRATION_SQL);
      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await left(c)).toEqual(GONE);
    });
  });

  it('leaves platform_api_skills its own skill_setting rows and denies another tenant', async () => {
    await inTx(async (c) => {
      const agent = randomUlid();
      await restoreSkillOptouts(c);
      await reapplyMigrationSql(c, MIGRATION_SQL);
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${WRITER}`);

      await c.query(SETTING_SQL, [A, agent, 'skill-x', false, 'user']);
      await c.query('UPDATE runtime.skill_setting SET enabled = true WHERE user_id = $1', [A]);
      expect(await settings(c)).toEqual([[agent, 'skill-x', true, 'user']]);
      await c.query('DELETE FROM runtime.skill_setting WHERE user_id = $1', [A]);
      expect(await settings(c)).toEqual([]);
      await expectDenied(
        c,
        SETTING_SQL,
        [B, agent, 'skill-x', false, 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });
});
