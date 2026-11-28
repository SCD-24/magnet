import {
  AgentSkillList,
  NATIVE_DEVELOPMENT_SKILL_KEYS,
  Skill,
  SkillList,
} from '@magnet/api-contract/skills';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT, admin, agents, getAgent, registryAgent } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { isHiddenSkill } from './skill-defaults.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

/**
 * Stand-in: the shipped web-research needs no tool action, so it needs `web_search:search` here.
 */
vi.mock('@magnet/api-contract/skills', async (original) => {
  const real = await original<typeof import('@magnet/api-contract/skills')>();
  const standIn = (s: (typeof real.BUILTIN_SKILLS)[number]) =>
    s.key === 'web-research' ? { ...s, requires: ['web_search:search'] } : s;
  const skills = real.BUILTIN_SKILLS.map(standIn);
  const builtinSkill = (key: string) => skills.find((s) => s.key === key);
  return { ...real, BUILTIN_SKILLS: skills, builtinSkill };
});

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const USER = ulid();
const CUSTOM = { key: 'code-review', builtin: false, name: 'Code review' };
const TEXTS = { description: 'Review a diff.', instructions: 'Review it.' };

/** One runtime.skill_setting row as @magnet/db reads it; `agent_id` null for a user default. */
interface Setting {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: string;
}

/** In-memory runtime.user_skills (custom rows) and runtime.skill_setting of one user. */
const db = { customs: [] as (typeof CUSTOM)[], settings: [] as Setting[] };
const seenSql: string[] = [];
const rowsOf = <T>(rows: T[]) => Promise.resolve({ rows, rowCount: rows.length });

function settingQuery(sql: string, p: unknown[]) {
  if (sql.startsWith('SELECT')) {
    return rowsOf(db.settings.filter((r) => r.agent_id === null || r.agent_id === p[1]));
  }
  const isDefault = sql.includes('agent_id IS NULL') || sql.includes('NULL, $2');
  const [agent, key, enabled] = (isDefault ? [null, ...p.slice(1)] : p.slice(1)) as [
    string | null,
    string,
    boolean,
  ];
  const same = (r: Setting) => r.agent_id === agent && r.skill_key === key;
  const before = db.settings.length;
  db.settings = db.settings.filter((r) => !same(r));
  if (sql.startsWith('DELETE')) {
    return Promise.resolve({ rows: [], rowCount: before - db.settings.length });
  }
  db.settings.push({ agent_id: agent, skill_key: key, enabled, source: 'user' });
  return rowsOf([]);
}

function fakePool(): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    seenSql.push(sql);
    if (sql.includes('runtime.skill_setting')) return settingQuery(sql, p);
    if (sql.includes('runtime.user_skills') && sql.startsWith('SELECT key')) {
      return rowsOf(db.customs.map((c) => ({ ...c, ...TEXTS })));
    }
    return rowsOf([]);
  });
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

let server: HttpServer;
let base: string;

const call = (method: string, path: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const byDefault = (key: string) => `/v1/me/skills/${key}/default`;
const ofAgent = (path = '') => `/v1/agents/${AGENT}/skills${path}`;
const list = async () => SkillList.parse(await (await call('GET', '/v1/me/skills')).json()).skills;
const agentList = async () =>
  AgentSkillList.parse(await (await call('GET', ofAgent())).json()).skills;
const byKey = <T extends { key: string }>(skills: T[], key: string) =>
  skills.find((s) => s.key === key);

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      agentAdmin: admin,
      pool: fakePool(),
      webOrigin: 'https://app.example',
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  db.customs = [CUSTOM];
  db.settings = [];
  seenSql.length = 0;
  getAgent.mockReset().mockResolvedValue({ ...registryAgent, tools: [] });
});

describe('skill default routes', () => {
  it('sets the default of a built-in and a custom skill and answers the skill', async () => {
    const res = await call('PUT', byDefault('web-research'), { enabled: false });
    expect(res.status).toBe(HTTP_OK);
    expect(Skill.parse(await res.json())).toMatchObject({
      key: 'web-research',
      defaultEnabled: false,
    });
    await call('PUT', byDefault('code-review'), { enabled: false });
    expect(db.settings.map((r) => [r.agent_id, r.skill_key, r.enabled, r.source])).toEqual([
      [null, 'web-research', false, 'user'],
      [null, 'code-review', false, 'user'],
    ]);
    expect(byKey(await list(), 'web-research')?.defaultEnabled).toBe(false);
    expect(byKey(await agentList(), 'code-review')).toMatchObject({
      enabled: false,
      source: 'default',
    });
  });

  it('clears a default with DELETE, 204 whether or not one was set', async () => {
    await call('PUT', byDefault('web-research'), { enabled: false });
    expect((await call('DELETE', byDefault('web-research'))).status).toBe(HTTP_NO_CONTENT);
    expect(db.settings).toEqual([]);
    expect((await call('DELETE', byDefault('web-research'))).status).toBe(HTTP_NO_CONTENT);
    expect(byKey(await list(), 'web-research')?.defaultEnabled).toBe(true);
  });

  it('answers 404 unknown_skill for a key the user has no skill for, writing nothing', async () => {
    for (const res of [
      await call('PUT', byDefault('nope'), { enabled: true }),
      await call('DELETE', byDefault('nope')),
    ]) {
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_skill' });
    }
    expect(db.settings).toEqual([]);
  });

  it('answers 400 for a bad body', async () => {
    const res = await call('PUT', byDefault('web-research'), { enabled: 'no' });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(db.settings).toEqual([]);
  });
});

describe('development-workflow skills while NATIVE_DEVELOPMENT is off', () => {
  it('leaves a dev key out of every list and answers 404 on every skill route', async () => {
    expect(byKey(await list(), 'dev-workflow')).toBeUndefined();
    expect(byKey(await agentList(), 'dev-workflow')).toBeUndefined();
    const texts = { name: 'dev-workflow', ...TEXTS };
    for (const res of [
      await call('PUT', byDefault('dev-workflow'), { enabled: true }),
      await call('DELETE', byDefault('dev-workflow')),
      await call('PUT', '/v1/me/skills/dev-workflow', texts),
      await call('DELETE', '/v1/me/skills/dev-workflow'),
      await call('PUT', ofAgent('/dev-workflow'), { enabled: true }),
    ]) {
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_skill' });
    }
    expect(db.settings).toEqual([]);
  });

  it('shows a dev key once the flag is on', () => {
    expect(isHiddenSkill({}, 'dev-workflow')).toBe(true);
    expect(isHiddenSkill({ nativeDevelopment: true }, 'dev-workflow')).toBe(false);
    expect(isHiddenSkill({}, 'strategy')).toBe(true);
    expect(isHiddenSkill({ nativeDevelopment: true }, 'strategy')).toBe(false);
    expect(isHiddenSkill({}, 'web-research')).toBe(false);
  });

  it('answers 404 unknown_skill for an engineering pattern key, writing nothing', async () => {
    const res = await call('PUT', byDefault('strategy'), { enabled: true });
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await res.json()).toMatchObject({ code: 'unknown_skill' });
    expect(db.settings).toEqual([]);
  });

  it.each([...NATIVE_DEVELOPMENT_SKILL_KEYS])(
    'hides %s with the flag off and shows it with the flag on',
    (key) => {
      expect(isHiddenSkill({}, key)).toBe(true);
      expect(isHiddenSkill({ nativeDevelopment: false }, key)).toBe(true);
      expect(isHiddenSkill({ nativeDevelopment: true }, key)).toBe(false);
    },
  );
});

describe('reserved skill keys', () => {
  it.each(['Web Research', 'dev-plan'])(
    'answers 409 reserved_key for a custom skill named %j, writing nothing',
    async (name) => {
      const res = await call('POST', '/v1/me/skills', { name, ...TEXTS });
      expect(res.status).toBe(HTTP_CONFLICT);
      expect(await res.json()).toMatchObject({
        code: 'reserved_key',
        message: 'this name is reserved for a built-in skill',
      });
      expect(seenSql.some((s) => s.startsWith('INSERT'))).toBe(false);
    },
  );
});

describe('agent skill list', () => {
  it('lists source and the requirements missing from the agent grants', async () => {
    await call('PUT', ofAgent('/code-review'), { enabled: false });
    const skills = await agentList();
    expect(byKey(skills, 'web-research')).toMatchObject({
      source: 'default',
      missing: ['web_search:search'],
    });
    expect(byKey(skills, 'code-review')).toMatchObject({ enabled: false, source: 'user' });
    expect(byKey(skills, 'code-review')).not.toHaveProperty('missing');
    const search = { toolId: 'web_search', version: 1, actions: ['search'] };
    getAgent.mockResolvedValue({ ...registryAgent, tools: [search] });
    expect(byKey(await agentList(), 'web-research')).not.toHaveProperty('missing');
  });
});
