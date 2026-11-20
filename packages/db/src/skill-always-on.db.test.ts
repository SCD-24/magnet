import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, asTenant, B, dbUrl, inTx, lockMigrationDdl, randomUlid } from './__fixtures__/db.js';
import { replaceSetupSkills, setAgentSkillSetting } from './skill-settings.js';
import { alwaysOnSkillKeys } from './skills.js';

const WRITER = 'platform_api_skills';

/** Runs `fn` as the skills writer for `user` in a transaction that is always rolled back. */
function asWriter(user: string, fn: (db: pg.PoolClient) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await asTenant(c, user);
    await c.query(`SET LOCAL ROLE ${WRITER}`);
    await fn(c as unknown as pg.PoolClient);
  });
}

/** Stores one custom skill of `user`, scoped to `scope` (null: all agents). */
async function addSkill(
  db: pg.PoolClient,
  user: string,
  key: string,
  scope: string | null = null,
): Promise<void> {
  await db.query(
    `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions, scope_agent_id)
     VALUES ($1, $2, false, $2, 'd', 'i', $3)`,
    [user, key, scope],
  );
}

describe.skipIf(!dbUrl)('always-on skill keys (integration)', () => {
  it('returns the skills a setup switched on and the ones scoped to the agent', async () => {
    await asWriter(A, async (db) => {
      const agent = randomUlid();
      for (const key of ['by-setup', 'scoped'])
        await addSkill(db, A, key, key === 'scoped' ? agent : null);
      await replaceSetupSkills(db, A, agent, ['by-setup']);
      expect(await alwaysOnSkillKeys(db, A, agent)).toEqual(new Set(['by-setup', 'scoped']));
    });
  });

  it('leaves out a skill the user switched on by hand', async () => {
    await asWriter(A, async (db) => {
      const agent = randomUlid();
      await addSkill(db, A, 'by-hand');
      await setAgentSkillSetting(db, A, agent, 'by-hand', true);
      expect(await alwaysOnSkillKeys(db, A, agent)).toEqual(new Set());
    });
  });

  it("leaves out a skill scoped to another agent and another agent's setup", async () => {
    await asWriter(A, async (db) => {
      const [agent, other] = [randomUlid(), randomUlid()];
      await addSkill(db, A, 'other-scoped', other);
      await addSkill(db, A, 'other-setup');
      await replaceSetupSkills(db, A, other, ['other-setup']);
      expect(await alwaysOnSkillKeys(db, A, agent)).toEqual(new Set());
    });
  });

  it("leaves out another user's skill", async () => {
    await asWriter(B, async (db) => {
      const agent = randomUlid();
      await addSkill(db, B, 'theirs', agent);
      await replaceSetupSkills(db, B, agent, ['theirs']);
      await asTenant(db as unknown as pg.Client, A);
      expect(await alwaysOnSkillKeys(db, A, agent)).toEqual(new Set());
      await asTenant(db as unknown as pg.Client, B);
      expect(await alwaysOnSkillKeys(db, B, agent)).toEqual(new Set(['theirs']));
    });
  });
});
