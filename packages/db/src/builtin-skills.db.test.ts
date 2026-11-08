import { readFileSync } from 'node:fs';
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
  new URL('../../../db/migrations/0129_builtin_skills_report_check.sql', import.meta.url),
  'utf8',
);
const CUSTOM_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, false, 'n', 'd', 'i')`;
const SKILL_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, $2, true, 'n', 'd', 'i')`;

describe.skipIf(!dbUrl)('runtime.user_skills built-in key check (0129, integration)', () => {
  it('accepts report-from-files as a built-in key and rejects an unknown one', async () => {
    await inTx(async (c) => {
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
