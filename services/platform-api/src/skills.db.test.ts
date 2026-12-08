/**
 * runtime.user_skills and runtime.skill_setting over real Postgres RLS: platform_api_skills
 * writes one user's skills and skill settings, which another user never sees and cannot forge; the
 * agent runtime (runtime_service) and agent worker (agent_worker_skills) read the effective
 * skills of an agent through the @magnet/db helpers and cannot write. An agent switched back to
 * the user's default over the routes follows later changes of that default.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import type { Client } from '@connectrpc/connect';
import { BUILTIN_SKILL_KEYS, builtinSkill } from '@magnet/api-contract/skills';
import {
  agentSkills,
  createPool,
  migrate,
  skillInstructions,
  skillSettingRows,
  skillsForAgent,
  userSkills,
  withUserContext,
} from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { createCustom, resetBuiltins, saveOverride, setAgentSkill } from './skills-store.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const FORGE_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions)
  VALUES ($1, 'web-research', true, 'x', 'x', 'x')`;
const READER_WRITE_SQL = `INSERT INTO runtime.skill_setting
  (user_id, agent_id, skill_key, enabled, source) VALUES ($1, $2, 'web-research', false, 'user')`;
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
  const agentB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let readers: pg.Pool[];
  let server: HttpServer | undefined;
  let base: string;

  /** A request of user B to the routes. */
  const callB = (method: string, path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: 'Bearer good-b', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const putAgent = (key: string, enabled: boolean) =>
    callB('PUT', `/v1/agents/${agentB}/skills/${key}`, { enabled });
  const putDefault = (key: string, enabled: boolean) =>
    callB('PUT', `/v1/me/skills/${key}/default`, { enabled });
  /** Agent B's view of one skill as [enabled, source], and whether it has a row of its own. */
  const viewB = async (key: string): Promise<unknown[]> =>
    withUserContext(api, userB, async (c) => {
      const skill = (await agentSkills(c, userB, agentB)).find((s) => s.key === key);
      const rows = await skillSettingRows(c, userB, agentB);
      const own = rows.some((r) => r.agentId === agentB && r.key === key);
      return [skill?.enabled, skill?.source, own];
    });

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = poolAs('platform_api_skills');
    readers = [poolAs('runtime_service'), poolAs('agent_worker_skills')];
    const getAgent = () => Promise.resolve({ agentId: agentB, name: '', tools: [] });
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: userA, b: userB }, agentB),
        agents: { getAgent } as unknown as Client<typeof Agents>,
        pool: api,
        webOrigin: 'https://app.example',
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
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
    await server?.close();
    const pools = [admin, api, ...(readers ?? [])] as (pg.Pool | undefined)[];
    if (pools[0] !== undefined) {
      for (const table of ['user_skills', 'skill_setting']) {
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
    const skills = await withUserContext(pool, userA, (c) =>
      skillsForAgent(c, userA, agentA, new Set()),
    );
    expect(skills.map((s) => s.key)).toEqual([
      'install-non-debian-app',
      'web-research',
      'report-from-files',
      'check-before-done',
      'web-reach',
      'mine-only',
    ]);
    expect(skills[1]).toMatchObject({ name: OVERRIDE.name, description: OVERRIDE.description });
    const read = (agent: string, key: string) =>
      withUserContext(pool, userA, (c) => skillInstructions(c, userA, agent, key, new Set()));
    expect(await read(agentA, 'web-research')).toBe(OVERRIDE.instructions);
    expect(await read(agentA, 'mine-only')).toBe(TEXTS.instructions);
    expect(await read(agentA, 'share-screenshot-or-file')).toBeNull();
    expect(await read(agentA2, 'share-screenshot-or-file')).toEqual(expect.any(String));
    expect(await read(agentA, 'unknown')).toBeNull();
    await expect(
      withUserContext(pool, userA, (c) => c.query(READER_WRITE_SQL, [userA, agentA])),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it('reset restores the built-ins and keeps custom skills and skill settings', async () => {
    await withUserContext(api, userA, (c) => resetBuiltins(c, userA));
    const skills = await withUserContext(api, userA, (c) =>
      skillsForAgent(c, userA, agentA, new Set()),
    );
    expect(skills.map((s) => s.key)).toEqual([
      'install-non-debian-app',
      'web-research',
      'report-from-files',
      'check-before-done',
      'web-reach',
      'mine-only',
    ]);
    expect(skills[1]?.name).toBe(builtinSkill('web-research')?.name);
  });

  it("makes an agent switched back to the user's default follow later default changes", async () => {
    await putAgent('web-research', false);
    expect(await viewB('web-research')).toEqual([false, 'user', true]);
    const on = await putAgent('web-research', true);
    expect(await on.json()).toMatchObject({ enabled: true, source: 'default' });
    expect(await viewB('web-research')).toEqual([true, 'default', false]);
    await putDefault('web-research', false);
    expect(await viewB('web-research')).toEqual([false, 'default', false]);
  });

  it("keeps an agent value other than the user's default over later default changes", async () => {
    await putDefault('report-from-files', false);
    const on = await putAgent('report-from-files', true);
    expect(await on.json()).toMatchObject({ enabled: true, source: 'user' });
    await putDefault('report-from-files', true);
    await putDefault('report-from-files', false);
    expect(await viewB('report-from-files')).toEqual([true, 'user', true]);
  });
});
