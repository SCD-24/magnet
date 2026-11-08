/**
 * runtime.user_skills and runtime.agent_skill_optouts over real Postgres RLS: platform_api_skills
 * writes one user's skills and opt-outs, which another user never sees and cannot forge; the
 * agent runtime (runtime_service) and agent worker (agent_worker_skills) read the effective
 * skills of an agent through the @magnet/db helpers and cannot write.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { BUILTIN_SKILL_KEYS, builtinSkill } from '@magnet/api-contract/skills';
import {
  createPool,
  migrate,
  skillInstructions,
  skillsForAgent,
  userSkills,
  withUserContext,
} from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCustom, resetBuiltins, saveOverride, setAgentSkill } from './skills-store.js';

const databaseUrl = process.env.DATABASE_URL;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const FORGE_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions)
  VALUES ($1, 'web-research', true, 'x', 'x', 'x')`;
const READER_WRITE_SQL = `INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key)
  VALUES ($1, $2, 'web-research')`;
const TEXTS = { name: 'Mine only', description: 'Mine.', instructions: 'Only mine.' };
const OVERRIDE = { name: 'research', description: 'Look it up.', instructions: 'Cite.' };

/** A pool whose connections act as `role`. */
function poolAs(role: string): pg.Pool {
  const pool = createPool(databaseUrl ?? '');
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

describe.skipIf(databaseUrl === undefined)('skills RLS (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agentA = ulid();
  const agentA2 = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let readers: pg.Pool[];

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = poolAs('platform_api_skills');
    readers = [poolAs('runtime_service'), poolAs('agent_worker_skills')];
    const def = builtinSkill('web-research');
    if (def === undefined) throw new Error('missing built-in web-research');
    await withUserContext(api, userA, (c) => saveOverride(c, userA, def, OVERRIDE));
    await withUserContext(api, userA, (c) => createCustom(c, userA, TEXTS));
    await withUserContext(api, userA, (c) =>
      setAgentSkill(c, userA, agentA, 'share-screenshot-or-file', false),
    );
  });
  afterAll(async () => {
    // The pools are unset when beforeAll failed (e.g. DATABASE_URL unreachable or not bootstrapped);
    // teardown must not throw over that setup error.
    const pools = [admin, api, ...(readers ?? [])] as (pg.Pool | undefined)[];
    if (pools[0] !== undefined) {
      for (const table of ['user_skills', 'agent_skill_optouts']) {
        await pools[0].query(`DELETE FROM runtime.${table} WHERE user_id = ANY($1)`, [
          [userA, userB],
        ]);
      }
    }
    await Promise.all(pools.map((p) => p?.end()));
  });

  it('keeps one user skills from the other and refuses a forged row', async () => {
    const mine = await withUserContext(api, userA, (c) => userSkills(c, userA));
    expect(mine.map((s) => s.key)).toEqual([...BUILTIN_SKILL_KEYS, 'mine-only']);
    const theirs = await withUserContext(api, userB, (c) => userSkills(c, userA));
    expect(theirs.map((s) => s.key)).toEqual([...BUILTIN_SKILL_KEYS]);
    expect(theirs.some((s) => s.customized)).toBe(false);
    await expect(
      withUserContext(api, userB, (c) => c.query(FORGE_SQL, [userA])),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it.each([0, 1])('lets reader %i read an agent effective skills, not write', async (i) => {
    const pool = readers[i] as pg.Pool;
    const skills = await withUserContext(pool, userA, (c) => skillsForAgent(c, userA, agentA));
    expect(skills.map((s) => s.key)).toEqual([
      'install-non-debian-app',
      'web-research',
      'report-from-files',
      'check-before-done',
      'mine-only',
    ]);
    expect(skills[1]).toMatchObject({ name: OVERRIDE.name, description: OVERRIDE.description });
    const read = (agent: string, key: string) =>
      withUserContext(pool, userA, (c) => skillInstructions(c, userA, agent, key));
    expect(await read(agentA, 'web-research')).toBe(OVERRIDE.instructions);
    expect(await read(agentA, 'mine-only')).toBe(TEXTS.instructions);
    expect(await read(agentA, 'share-screenshot-or-file')).toBeNull();
    expect(await read(agentA2, 'share-screenshot-or-file')).toEqual(expect.any(String));
    expect(await read(agentA, 'unknown')).toBeNull();
    await expect(
      withUserContext(pool, userA, (c) => c.query(READER_WRITE_SQL, [userA, agentA])),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it('reset restores the built-ins and keeps custom skills and opt-outs', async () => {
    await withUserContext(api, userA, (c) => resetBuiltins(c, userA));
    const skills = await withUserContext(api, userA, (c) => skillsForAgent(c, userA, agentA));
    expect(skills.map((s) => s.key)).toEqual([
      'install-non-debian-app',
      'web-research',
      'report-from-files',
      'check-before-done',
      'mine-only',
    ]);
    expect(skills[1]?.name).toBe(builtinSkill('web-research')?.name);
  });
});
