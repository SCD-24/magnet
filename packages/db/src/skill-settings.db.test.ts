import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, asTenant, dbUrl, inTx, lockMigrationDdl, randomUlid } from './__fixtures__/db.js';
import {
  clearAgentSkillSetting,
  clearSetupSkills,
  deleteSkillSettings,
  replaceSetupSkills,
  setAgentSkillSetting,
  setUserSkillDefault,
  skillSettingRows,
} from './skill-settings.js';
import { agentSkills, skillInstructions, skillsForAgent, userSkills } from './skills.js';

const WRITER = 'platform_api_skills';
const BUILTIN = 'web-research';
const CUSTOM = 'triage-inbox';
const HIDDEN = 'dev-setup';

/**
 * Runs `fn` as the skills writer for user A in a transaction that is always rolled back. It holds
 * the migration lock first: other files re-apply migration 0175 on the tables these tests touch.
 */
function asWriter(fn: (db: pg.PoolClient) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await asTenant(c, A);
    await c.query(`SET LOCAL ROLE ${WRITER}`);
    await fn(c as unknown as pg.PoolClient);
  });
}

/** Stores one unscoped custom skill of user A. */
async function addCustom(db: pg.PoolClient, key: string): Promise<void> {
  await db.query(
    `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
     VALUES ($1, $2, false, $2, 'd', $3)`,
    [A, key, `instructions of ${key}`],
  );
}

/** The agent's view of one skill as [enabled, source]. */
async function viewOf(db: pg.PoolClient, agent: string, key: string): Promise<unknown[]> {
  const skill = (await agentSkills(db, A, agent)).find((s) => s.key === key);
  return [skill?.enabled, skill?.source];
}

/** One stored row with its physical position, which any write of the row would change. */
async function storedRow(db: pg.PoolClient, agent: string, key: string): Promise<unknown[]> {
  const res = await db.query(
    `SELECT ctid::text AS position, * FROM runtime.skill_setting
     WHERE user_id = $1 AND agent_id = $2 AND skill_key = $3`,
    [A, agent, key],
  );
  return res.rows;
}

/** The agent's own rows as [key, enabled, source]. */
async function ownRows(db: pg.PoolClient, agent: string): Promise<unknown[][]> {
  const rows = await skillSettingRows(db, A, agent);
  return rows.filter((r) => r.agentId === agent).map((r) => [r.key, r.enabled, r.source]);
}

describe.skipIf(!dbUrl)('skill settings (integration)', () => {
  it('resolves an agent row over the user default over the built-in default', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      expect(await viewOf(db, agent, BUILTIN)).toEqual([true, 'default']);
      await setUserSkillDefault(db, A, BUILTIN, false);
      expect(await viewOf(db, agent, BUILTIN)).toEqual([false, 'default']);
      expect((await userSkills(db, A)).find((s) => s.key === BUILTIN)?.defaultEnabled).toBe(false);
      await setAgentSkillSetting(db, A, agent, BUILTIN, true);
      expect(await viewOf(db, agent, BUILTIN)).toEqual([true, 'user']);
    });
  });

  it('switches a custom skill on by default', async () => {
    await asWriter(async (db) => {
      await addCustom(db, CUSTOM);
      expect((await userSkills(db, A)).find((s) => s.key === CUSTOM)?.defaultEnabled).toBe(true);
      expect(await viewOf(db, randomUlid(), CUSTOM)).toEqual([true, 'default']);
    });
  });

  it('hides a skill with a user default off from every agent without its own row', async () => {
    await asWriter(async (db) => {
      const [plain, own] = [randomUlid(), randomUlid()];
      await setAgentSkillSetting(db, A, own, BUILTIN, true);
      await setUserSkillDefault(db, A, BUILTIN, false);
      expect((await skillsForAgent(db, A, plain, new Set())).map((s) => s.key)).not.toContain(
        BUILTIN,
      );
      expect(await skillInstructions(db, A, plain, BUILTIN, new Set())).toBeNull();
      expect((await skillsForAgent(db, A, own, new Set())).map((s) => s.key)).toContain(BUILTIN);
    });
  });

  it('never overwrites a user row from a setup, and replaces only setup rows', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await setAgentSkillSetting(db, A, agent, BUILTIN, false);
      await replaceSetupSkills(db, A, agent, [BUILTIN, 'report-from-files']);
      expect(await ownRows(db, agent)).toEqual([
        ['report-from-files', true, 'setup'],
        [BUILTIN, false, 'user'],
      ]);
      await replaceSetupSkills(db, A, agent, ['check-before-done']);
      expect(await ownRows(db, agent)).toEqual([
        ['check-before-done', true, 'setup'],
        [BUILTIN, false, 'user'],
      ]);
      await clearSetupSkills(db, A, agent);
      expect(await ownRows(db, agent)).toEqual([[BUILTIN, false, 'user']]);
    });
  });

  it('leaves a kept setup row as it was on a replace and on a clear', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await replaceSetupSkills(db, A, agent, [HIDDEN, 'report-from-files']);
      const before = await storedRow(db, agent, HIDDEN);
      expect(before).toHaveLength(1);
      await replaceSetupSkills(db, A, agent, [HIDDEN, 'check-before-done'], [HIDDEN]);
      expect(await ownRows(db, agent)).toEqual([
        ['check-before-done', true, 'setup'],
        [HIDDEN, true, 'setup'],
      ]);
      expect(await storedRow(db, agent, HIDDEN)).toEqual(before);
      await clearSetupSkills(db, A, agent, [HIDDEN]);
      expect(await ownRows(db, agent)).toEqual([[HIDDEN, true, 'setup']]);
      expect(await storedRow(db, agent, HIDDEN)).toEqual(before);
    });
  });

  it('turns a setup row into a user row on a user toggle', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await replaceSetupSkills(db, A, agent, [BUILTIN]);
      expect(await viewOf(db, agent, BUILTIN)).toEqual([true, 'setup']);
      await setAgentSkillSetting(db, A, agent, BUILTIN, true);
      expect(await ownRows(db, agent)).toEqual([[BUILTIN, true, 'user']]);
      await clearSetupSkills(db, A, agent);
      expect(await ownRows(db, agent)).toEqual([[BUILTIN, true, 'user']]);
    });
  });

  it("removes only one agent's row for one key on clearAgentSkillSetting", async () => {
    await asWriter(async (db) => {
      const [agent, other] = [randomUlid(), randomUlid()];
      await setUserSkillDefault(db, A, BUILTIN, false);
      await setAgentSkillSetting(db, A, agent, BUILTIN, true);
      await replaceSetupSkills(db, A, agent, ['report-from-files']);
      await setAgentSkillSetting(db, A, other, BUILTIN, true);
      expect(await clearAgentSkillSetting(db, A, agent, BUILTIN)).toBe(true);
      expect(await clearAgentSkillSetting(db, A, agent, BUILTIN)).toBe(false);
      expect(await ownRows(db, agent)).toEqual([['report-from-files', true, 'setup']]);
      expect(await ownRows(db, other)).toEqual([[BUILTIN, true, 'user']]);
      expect(await viewOf(db, agent, BUILTIN)).toEqual([false, 'default']);
    });
  });

  it('gives no instructions for a skill an agent row switched off', async () => {
    await asWriter(async (db) => {
      const [off, on] = [randomUlid(), randomUlid()];
      await setAgentSkillSetting(db, A, off, BUILTIN, false);
      expect(await skillInstructions(db, A, off, BUILTIN, new Set())).toBeNull();
      expect(await skillInstructions(db, A, on, BUILTIN, new Set())).not.toBeNull();
    });
  });

  it('removes every row of one key on deleteSkillSettings', async () => {
    await asWriter(async (db) => {
      const [first, second] = [randomUlid(), randomUlid()];
      await addCustom(db, CUSTOM);
      await setUserSkillDefault(db, A, CUSTOM, false);
      await setAgentSkillSetting(db, A, first, CUSTOM, true);
      await replaceSetupSkills(db, A, second, [CUSTOM, BUILTIN]);
      await deleteSkillSettings(db, A, CUSTOM);
      expect(await skillSettingRows(db, A)).toEqual([]);
      expect(await ownRows(db, first)).toEqual([]);
      expect(await ownRows(db, second)).toEqual([[BUILTIN, true, 'setup']]);
    });
  });
});
