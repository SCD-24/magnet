import { BUILTIN_SKILLS, type BuiltinSkill } from '@magnet/api-contract/skills';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, inTx, lockMigrationDdl, randomUlid } from './__fixtures__/db.js';
import {
  replaceSetupSkills,
  setAgentSkillSetting,
  setUserSkillDefault,
  skillSettingRows,
} from './skill-settings.js';
import { agentSkills, skillInstructions, skillsForAgent, userSkills } from './skills.js';

const WRITER = 'platform_api_skills';

const OPT_IN = BUILTIN_SKILLS.find((s) => s.optIn) as BuiltinSkill;
const GENERAL = BUILTIN_SKILLS.find((s) => !s.optIn && s.requires.length === 0) as BuiltinSkill;
const FULL: ReadonlySet<string> = new Set(OPT_IN.requires);
const DROPPED = OPT_IN.requires.at(-1) as string;
const PARTIAL: ReadonlySet<string> = new Set(OPT_IN.requires.slice(0, -1));
const NONE: ReadonlySet<string> = new Set();

function asWriter(fn: (db: pg.PoolClient, c: pg.Client) => Promise<void>): Promise<void> {
  return inTx(async (c) => {
    await lockMigrationDdl(c);
    await asTenant(c, A);
    await c.query(`SET LOCAL ROLE ${WRITER}`);
    await fn(c as unknown as pg.PoolClient, c);
  });
}

async function listed(
  db: pg.PoolClient,
  user: string,
  agent: string,
  granted: ReadonlySet<string>,
): Promise<string[]> {
  return (await skillsForAgent(db, user, agent, granted)).map((s) => s.key);
}

async function viewOf(db: pg.PoolClient, user: string, agent: string): Promise<unknown[]> {
  const skill = (await agentSkills(db, user, agent, FULL)).find((s) => s.key === OPT_IN.key);
  return [skill?.enabled, skill?.source];
}

async function onFor(db: pg.PoolClient, agent: string): Promise<boolean> {
  return (await listed(db, A, agent, FULL)).includes(OPT_IN.key);
}

describe.skipIf(!dbUrl)('opt-in built-in skills (integration)', () => {
  it('keeps an opt-in built-in off with no row, even with every requirement granted', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      const mine = (await userSkills(db, A)).find((s) => s.key === OPT_IN.key);
      expect(mine?.defaultEnabled).toBe(false);
      expect(await viewOf(db, A, agent)).toEqual([false, 'default']);
      expect(await listed(db, A, agent, FULL)).not.toContain(OPT_IN.key);
      expect(await skillInstructions(db, A, agent, OPT_IN.key, FULL)).toBeNull();
    });
  });

  it('lists an opt-in built-in an agent row switched on when every requirement is granted', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await setAgentSkillSetting(db, A, agent, OPT_IN.key, true);
      expect(await listed(db, A, agent, FULL)).toContain(OPT_IN.key);
      expect(await skillInstructions(db, A, agent, OPT_IN.key, FULL)).toBe(OPT_IN.instructions);
    });
  });

  it('hides a switched-on opt-in built-in with one requirement missing', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await setAgentSkillSetting(db, A, agent, OPT_IN.key, true);
      expect(await listed(db, A, agent, PARTIAL)).not.toContain(OPT_IN.key);
      expect(await skillInstructions(db, A, agent, OPT_IN.key, PARTIAL)).toBeNull();
      const view = (await agentSkills(db, A, agent, PARTIAL)).find((s) => s.key === OPT_IN.key);
      expect(view?.missing).toEqual([DROPPED]);
      expect(await listed(db, A, agent, NONE)).not.toContain(OPT_IN.key);
    });
  });

  it('switches it on by a user default true, and an agent row of false still wins', async () => {
    await asWriter(async (db) => {
      const [plain, off] = [randomUlid(), randomUlid()];
      await setAgentSkillSetting(db, A, off, OPT_IN.key, false);
      await setUserSkillDefault(db, A, OPT_IN.key, true);
      expect(await viewOf(db, A, plain)).toEqual([true, 'default']);
      expect(await onFor(db, plain)).toBe(true);
      expect(await viewOf(db, A, off)).toEqual([false, 'user']);
      expect(await onFor(db, off)).toBe(false);
    });
  });

  it('switches it on by a setup row like a user row', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      await replaceSetupSkills(db, A, agent, [OPT_IN.key]);
      expect(await viewOf(db, A, agent)).toEqual([true, 'setup']);
      expect(await onFor(db, agent)).toBe(true);
    });
  });

  it("keeps one tenant's rows from another", async () => {
    await asWriter(async (db, c) => {
      const [agent, setup] = [randomUlid(), randomUlid()];
      await setUserSkillDefault(db, A, OPT_IN.key, true);
      await setAgentSkillSetting(db, A, agent, OPT_IN.key, true);
      await replaceSetupSkills(db, A, setup, [OPT_IN.key]);
      await asTenant(c, B);
      expect(await skillSettingRows(db, B, agent)).toEqual([]);
      const theirs = (await userSkills(db, B)).find((s) => s.key === OPT_IN.key);
      expect(theirs?.defaultEnabled).toBe(false);
      for (const id of [agent, setup]) {
        expect(await viewOf(db, B, id)).toEqual([false, 'default']);
        expect(await listed(db, B, id, FULL)).not.toContain(OPT_IN.key);
      }
    });
  });

  it('lists a built-in with no requirements with an empty set', async () => {
    await asWriter(async (db) => {
      const agent = randomUlid();
      expect(await listed(db, A, agent, NONE)).toContain(GENERAL.key);
      expect(await skillInstructions(db, A, agent, GENERAL.key, NONE)).toBe(GENERAL.instructions);
    });
  });
});
