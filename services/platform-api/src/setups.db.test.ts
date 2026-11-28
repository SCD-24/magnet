/**
 * runtime.user_setup and the setup rows of runtime.skill_setting over real Postgres RLS (pool = a
 * test role inheriting platform_api_setups and platform_api_skills, like the deployed service
 * role): saved setups are per user and capped under the per-user lock, and an agent's setup skill
 * rows follow the setup of its active definition without touching the user's rows.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { readFileSync } from 'node:fs';
import type { Client } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import {
  MAX_SAVED_SETUPS,
  SETUP_KEY_PATTERN,
  SETUP_SKILLS_MAX,
  SETUP_TOOLS_MAX,
} from '@magnet/api-contract/setups';
import {
  createPool,
  migrate,
  setAgentSkillSetting,
  skillSettingRows,
  withUserContext,
} from '@magnet/db';
import type { AgentAdmin } from '@magnet/guard-proto';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pendingSetupSkills, writeSetupSkillRows } from './setup-skill-rows.js';
import { createSetup, deleteSetup, readSetup, readSetups } from './setups-store.js';

const databaseUrl = process.env.DATABASE_URL;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const PG_CHECK_VIOLATION = '23514';
const TEST_ROLE = 'platform_api_setups_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_setups, platform_api_skills;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const FORGE_SQL = `INSERT INTO runtime.user_setup (user_id, key, title, tools)
  VALUES ($1, $2, 'x', '[]'::jsonb)`;
const TEMPLATE_SQL = `INSERT INTO runtime.user_agent_templates
    (user_id, key, builtin, title, description, instructions, setup_key)
  VALUES ($1, 'dev', true, 't', 'd', 'i', $2)`;
/** The registry's pattern for an agent definition's setup.key. */
const REGISTRY_SETUP_KEY = new RegExp(
  (
    JSON.parse(
      readFileSync(
        new URL('../../agent-registry/src/spec/agent-definition.schema.json', import.meta.url),
        'utf8',
      ),
    ) as { properties: { setup: { properties: { key: { pattern: string } } } } }
  ).properties.setup.properties.key.pattern,
);
const [FIRST, SECOND, USER_OFF, UNWRITTEN] = BUILTIN_SKILL_KEYS as unknown as string[] as [
  string,
  string,
  string,
  string,
];
const TOOLS = DEFAULT_AGENT_TOOLS.slice(0, 2).map((t) => ({ ...t, actions: [...t.actions] }));
/** `n` tool grants (repeats of the first default). */
const manyTools = (n: number) => Array.from({ length: n }, () => TOOLS[0] as (typeof TOOLS)[0]);
const manySkills = (n: number) => Array.from({ length: n }, (_, i) => `skill-${i}`);
const setup = (title: string, skills: string[] = []) => ({
  title,
  description: '',
  tools: TOOLS,
  skills,
  subAgents: false,
});

describe.skipIf(databaseUrl === undefined)('saved setups (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const capped = ulid();
  const agent = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  /** The setup key of the agent's active definition, as the registry would answer it. */
  let activeKey: string | undefined;
  const agentAdmin = {
    getDefinition: () => {
      const spec = {
        tools: TOOLS,
        ...(activeKey ? { setup: { key: activeKey, sub_agents: true, added: [] } } : {}),
      };
      return Promise.resolve({
        version: 1,
        specJson: new TextEncoder().encode(JSON.stringify(spec)),
      });
    },
  } as unknown as Client<typeof AgentAdmin>;
  const inA = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withUserContext(api, userA, fn);
  const agentRows = async () =>
    (await inA((c) => skillSettingRows(c, userA, agent))).filter((r) => r.agentId !== null);

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  });
  afterAll(async () => {
    // The pools are unset when beforeAll failed; teardown must not throw over that setup error.
    const pools = [admin, api] as (pg.Pool | undefined)[];
    for (const table of ['user_setup', 'skill_setting']) {
      await pools[0]?.query(`DELETE FROM runtime.${table} WHERE user_id = ANY($1)`, [
        [userA, userB, capped],
      ]);
    }
    await Promise.all(pools.map((p) => p?.end()));
  });

  it('stores, reads and deletes the caller setups, oldest first, unseen by another user', async () => {
    const one = await inA((c) => createSetup(c, userA, setup('One', [FIRST])));
    const two = await inA((c) => createSetup(c, userA, setup('Two')));
    if (one === null || two === null) throw new Error('setup not saved');
    expect(one).toEqual({ key: one.key, ...setup('One', [FIRST]) });
    expect(await inA(readSetups)).toEqual([one, two]);
    expect(await inA((c) => readSetup(c, one.key))).toEqual(one);
    expect(await withUserContext(api, userB, readSetups)).toEqual([]);
    expect(await withUserContext(api, userB, (c) => readSetup(c, one.key))).toBeUndefined();
    expect(await withUserContext(api, userB, (c) => deleteSetup(c, one.key))).toBe(false);
    await expect(
      withUserContext(api, userB, (c) =>
        c.query(FORGE_SQL, [userA, `custom-${ulid().toLowerCase()}`]),
      ),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
    expect(await inA((c) => deleteSetup(c, two.key))).toBe(true);
    expect(await inA((c) => deleteSetup(c, two.key))).toBe(false);
    expect(await inA(readSetups)).toEqual([one]);
  });

  it('saves a key that fits the general setup key, the template CHECK and the registry', async () => {
    const saved = await inA((c) => createSetup(c, userA, setup('Fits')));
    if (saved === null) throw new Error('setup not saved');
    expect(saved.key).toMatch(SETUP_KEY_PATTERN);
    expect(saved.key).toMatch(REGISTRY_SETUP_KEY);
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [userA]);
      await c.query(TEMPLATE_SQL, [userA, saved.key]);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('keeps concurrent saves at the limit', async () => {
    const saves = Array.from({ length: MAX_SAVED_SETUPS + 3 }, (_, i) =>
      withUserContext(api, capped, (c) => createSetup(c, capped, setup(`S${i}`))),
    );
    const made = await Promise.all(saves);
    expect(made.filter((m) => m !== null)).toHaveLength(MAX_SAVED_SETUPS);
    expect(await withUserContext(api, capped, readSetups)).toHaveLength(MAX_SAVED_SETUPS);
  });

  it('stores a setup at SETUP_TOOLS_MAX and SETUP_SKILLS_MAX; the CHECKs refuse one more', async () => {
    const inB = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withUserContext(api, userB, fn);
    // The CHECK holds the same cap as the constant, 48: pin both, so a drift in either shows.
    expect(SETUP_SKILLS_MAX).toBe(48);
    const full = { ...setup('Full'), tools: manyTools(SETUP_TOOLS_MAX) };
    const fits = await inB((c) =>
      createSetup(c, userB, { ...full, skills: manySkills(SETUP_SKILLS_MAX) }),
    );
    expect(fits?.tools).toHaveLength(SETUP_TOOLS_MAX);
    const tooManyTools = { ...full, tools: manyTools(SETUP_TOOLS_MAX + 1) };
    await expect(inB((c) => createSetup(c, userB, tooManyTools))).rejects.toMatchObject({
      code: PG_CHECK_VIOLATION,
    });
    const tooManySkills = { ...full, skills: manySkills(SETUP_SKILLS_MAX + 1) };
    await expect(inB((c) => createSetup(c, userB, tooManySkills))).rejects.toMatchObject({
      code: PG_CHECK_VIOLATION,
    });
    expect(await inB(readSetups)).toHaveLength(1);
  });

  it('writes the skill rows of the active definition setup, never over a user row', async () => {
    const older = await inA((c) => createSetup(c, userA, setup('Older', [FIRST])));
    const newer = await inA((c) => createSetup(c, userA, setup('Newer', [SECOND, USER_OFF])));
    if (older === null || newer === null) throw new Error('setup not saved');
    const write = () => writeSetupSkillRows({ pool: api, agentAdmin }, userA, agent);
    activeKey = older.key;
    await write();
    expect(await agentRows()).toEqual([
      { agentId: agent, key: FIRST, enabled: true, source: 'setup' },
    ]);
    // A write that started for the older setup lands after the newer one became active.
    await inA((c) => setAgentSkillSetting(c, userA, agent, USER_OFF, false));
    activeKey = newer.key;
    await write();
    expect(await agentRows()).toHaveLength(2);
    expect(await agentRows()).toEqual(
      expect.arrayContaining([
        { agentId: agent, key: SECOND, enabled: true, source: 'setup' },
        { agentId: agent, key: USER_OFF, enabled: false, source: 'user' },
      ]),
    );
    const skills = [SECOND, USER_OFF, UNWRITTEN];
    expect(await inA((c) => pendingSetupSkills(c, userA, agent, skills))).toEqual([UNWRITTEN]);
    activeKey = `custom-${ulid().toLowerCase()}`;
    await write();
    expect((await agentRows()).map((r) => r.source)).toEqual(['user']);
    activeKey = undefined;
    await write();
    expect((await agentRows()).map((r) => r.key)).toEqual([USER_OFF]);
  });
});
