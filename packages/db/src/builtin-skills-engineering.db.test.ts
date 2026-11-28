import { readFileSync } from 'node:fs';
import { ENGINEERING_SKILL_KEYS } from '@magnet/api-contract/skills';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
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
  new URL('../../../db/migrations/0254_engineering_skill_keys.sql', import.meta.url),
  'utf8',
);
const KEY = 'strategy';
/** The nineteen keys 0254 reserved. The three testing keys are covered in builtin-skills-testing.db.test.ts. */
const RESERVED_BY_0254 = ENGINEERING_SKILL_KEYS.slice(0, 19);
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
const ROW_SQL = `SELECT to_jsonb(s) AS row FROM runtime.user_skills s
  WHERE user_id = $1 AND key = $2`;
/** The keys user A holds, per table. */
const KEYS_SQL = `SELECT 'user_skills' AS t, key FROM runtime.user_skills WHERE user_id = $1
  UNION ALL SELECT 'skill_version', key FROM runtime.skill_version WHERE user_id = $1
  UNION ALL SELECT 'skill_proposal', key FROM runtime.skill_proposal WHERE user_id = $1
  UNION ALL SELECT 'skill_setting', skill_key FROM runtime.skill_setting WHERE user_id = $1
  ORDER BY 1, 2`;
const TABLES = ['skill_proposal', 'skill_setting', 'skill_version', 'user_skills'];
const SETUP_SQL = `INSERT INTO runtime.user_setup (user_id, key, title, tools, skills)
  VALUES ($1, $2, 't', '[]'::jsonb, $3::text[])`;
const SETUP_SKILLS_SQL = 'SELECT skills FROM runtime.user_setup WHERE user_id = $1 AND key = $2';
const SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, skills, status)
  VALUES ($1, $2, $3, $3, $3, $3, 1, 'n', 'b', '[]'::jsonb, $4::jsonb, 'running')`;
const SUB_AGENT_SKILLS_SQL = 'SELECT skills FROM runtime.sub_agent WHERE id = $1 AND user_id = $2';

/** The pre-0254 state: the engineering keys were valid custom keys, so the constraint omits them. */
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

/** User A's whole `user_skills` row keyed `key`. */
async function skillRow(c: pg.Client, key: string): Promise<unknown> {
  const res = await c.query<{ row: unknown }>(ROW_SQL, [A, key]);
  return res.rows[0]?.row;
}

/** Saves a setup of `user` listing `skills`, leaves `user` as the tenant and returns its key. */
async function addSetup(c: pg.Client, user: string, skills: string[]): Promise<string> {
  const key = `custom-${randomUlid().toLowerCase()}`;
  await asTenant(c, user);
  await c.query(SETUP_SQL, [user, key, skills]);
  return key;
}

/** The skills of `user`'s setup `key`. */
async function setupSkills(c: pg.Client, user: string, key: string): Promise<unknown> {
  await asTenant(c, user);
  const res = await c.query<{ skills: string[] }>(SETUP_SKILLS_SQL, [user, key]);
  return res.rows[0]?.skills;
}

/** Spawns a running sub-agent of `user` holding `skills`, leaves `user` as the tenant, returns its id. */
async function addSubAgent(c: pg.Client, user: string, skills: string[]): Promise<string> {
  const id = randomUlid();
  await asTenant(c, user);
  await c.query(SUB_AGENT_SQL, [id, user, randomUlid(), JSON.stringify(skills)]);
  return id;
}

/** The skills of `user`'s sub-agent `id`. */
async function subAgentSkills(c: pg.Client, user: string, id: string): Promise<unknown> {
  await asTenant(c, user);
  const res = await c.query<{ skills: string[] }>(SUB_AGENT_SKILLS_SQL, [id, user]);
  return res.rows[0]?.skills;
}

describe.skipIf(!dbUrl)('reserved engineering skill keys (0254, integration)', () => {
  it.each(RESERVED_BY_0254)('accepts %s as built-in only', async (key) => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await expectDenied(c, CUSTOM_SQL, [A, key], PG_CHECK_VIOLATION);
      await c.query(SKILL_SQL, [A, key]);
    });
  });

  it('keeps the earlier built-in keys and refuses an unknown one', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query(SKILL_SQL, [A, 'web-reach']);
      await c.query(SKILL_SQL, [A, 'dev-frontend-design']);
      await expectDenied(c, SKILL_SQL, [A, 'not-a-builtin'], PG_CHECK_VIOLATION);
    });
  });

  it('renames a custom strategy with its rows in the three dependent tables', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(CUSTOM_SQL, [A, KEY]);
      await addDependents(c, KEY);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual(TABLES.map((t) => `${t}:${KEY}-custom`));
    });
  });

  it('takes the next suffix and leaves the existing strategy-custom untouched', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(CUSTOM_SQL, [A, KEY]);
      await c.query(CUSTOM_SQL, [A, `${KEY}-custom`]);
      const existing = await skillRow(c, `${KEY}-custom`);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual([
        `user_skills:${KEY}-custom`,
        `user_skills:${KEY}-custom-2`,
      ]);
      expect(await skillRow(c, `${KEY}-custom`)).toEqual(existing);
    });
  });

  it('renames two clashing keys of one user in one run', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      for (const key of ['fakes', 'decorators']) {
        await c.query(CUSTOM_SQL, [A, key]);
        await addDependents(c, key);
      }

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual(
        TABLES.flatMap((t) => [`${t}:decorators-custom`, `${t}:fakes-custom`]),
      );
    });
  });

  it('renames the history of a deleted custom skill held only in skill_version', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(VERSION_SQL, [randomUlid(), A, KEY]);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await heldKeys(c)).toEqual([`skill_version:${KEY}-custom`]);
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
});

describe.skipIf(!dbUrl)('saved setups and the renamed keys (0254, integration)', () => {
  it('rewrites two renamed keys of a setup among others and keeps the order', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      for (const key of [KEY, 'fakes']) await c.query(CUSTOM_SQL, [A, key]);
      const skills = ['web-research', KEY, 'my-own', 'fakes', 'dev-plan'];
      const setup = await addSetup(c, A, skills);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await setupSkills(c, A, setup)).toEqual([
        ...['web-research', `${KEY}-custom`, 'my-own', 'fakes-custom', 'dev-plan'],
      ]);
    });
  });

  it("leaves another user's setup listing strategy with no custom skill untouched", async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(CUSTOM_SQL, [A, KEY]);
      const mine = await addSetup(c, A, [KEY]);
      const theirs = await addSetup(c, B, [KEY]);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await setupSkills(c, A, mine)).toEqual([`${KEY}-custom`]);
      expect(await setupSkills(c, B, theirs)).toEqual([KEY]);
    });
  });
});

describe.skipIf(!dbUrl)('sub-agent snapshots and renamed keys (0254, integration)', () => {
  it('rewrites several renamed keys of a snapshot among others and keeps the order', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      for (const key of [KEY, 'fakes', 'decorators']) await c.query(CUSTOM_SQL, [A, key]);
      const skills = ['web-research', KEY, 'my-own', 'fakes', 'dev-plan', 'decorators'];
      const agent = await addSubAgent(c, A, skills);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await subAgentSkills(c, A, agent)).toEqual([
        ...['web-research', `${KEY}-custom`, 'my-own'],
        ...['fakes-custom', 'dev-plan', 'decorators-custom'],
      ]);
    });
  });

  it("leaves another user's snapshot listing strategy with no custom skill untouched", async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(CUSTOM_SQL, [A, KEY]);
      const mine = await addSubAgent(c, A, [KEY]);
      const theirs = await addSubAgent(c, B, [KEY]);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await subAgentSkills(c, A, mine)).toEqual([`${KEY}-custom`]);
      expect(await subAgentSkills(c, B, theirs)).toEqual([KEY]);
    });
  });

  it('keeps an empty snapshot [] while it rewrites a sibling', async () => {
    await inTx(async (c) => {
      await beforeReservedKey(c);
      await c.query(CUSTOM_SQL, [A, KEY]);
      const empty = await addSubAgent(c, A, []);
      const sibling = await addSubAgent(c, A, [KEY]);

      await reapplyMigrationSql(c, MIGRATION_SQL);

      expect(await subAgentSkills(c, A, empty)).toEqual([]);
      expect(await subAgentSkills(c, A, sibling)).toEqual([`${KEY}-custom`]);
    });
  });
});
