import { AgentSkill, AgentSkillList, BUILTIN_SKILLS, SkillList } from '@magnet/api-contract/skills';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT, admin, agents, getAgent, registryAgent } from './agent-create-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const USER = ulid();
const TOOL_VERSION = 1;
const OPT_IN = BUILTIN_SKILLS.find((s) => s.optIn);
if (OPT_IN === undefined) throw new Error('no opt-in built-in skill');
const KEY = OPT_IN.key;
const REQUIRES = [...OPT_IN.requires];

/** One runtime.skill_setting row as @magnet/db reads it; `agent_id` null for a user default. */
interface Setting {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: string;
}

const db = { settings: [] as Setting[] };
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
  const query = vi.fn((sql: string, p: unknown[] = []) =>
    sql.includes('runtime.skill_setting') ? settingQuery(sql, p) : rowsOf([]),
  );
  const connect = () => Promise.resolve({ query, release: vi.fn() });
  return { connect } as unknown as pg.Pool;
}

const servers: HttpServer[] = [];

/** Starts the routes over the fake pool with the flag as given; returns the request helpers. */
async function start(nativeDevelopment: boolean) {
  const server = await startHttpServer({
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
      nativeDevelopment,
    }),
  });
  servers.push(server);
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const list = async () =>
    SkillList.parse(await (await call('GET', '/v1/me/skills')).json()).skills;
  const agentList = async () =>
    AgentSkillList.parse(await (await call('GET', `/v1/agents/${AGENT}/skills`)).json()).skills;
  return { call, list, agentList };
}

const byKey = <T extends { key: string }>(skills: T[]) => skills.find((s) => s.key === KEY);
const ofAgent = `/v1/agents/${AGENT}/skills/${KEY}`;
const byDefault = `/v1/me/skills/${KEY}/default`;
const rows = () => db.settings.map((r) => [r.agent_id, r.skill_key, r.enabled, r.source]);

afterAll(() => Promise.all(servers.map((s) => s.close())));
beforeEach(() => {
  db.settings = [];
  getAgent.mockReset().mockResolvedValue({ ...registryAgent, tools: [] });
});

describe('an opt-in built-in skill with NATIVE_DEVELOPMENT on', () => {
  it('lists it off by default for the user', async () => {
    const { list } = await start(true);
    expect(byKey(await list())).toMatchObject({ key: KEY, builtin: true, defaultEnabled: false });
  });

  it('lists it disabled by default for an agent without its tools, with its requirements', async () => {
    const { agentList } = await start(true);
    expect(REQUIRES.length).toBeGreaterThan(0);
    expect(byKey(await agentList())).toMatchObject({
      enabled: false,
      source: 'default',
      missing: REQUIRES,
    });
  });

  it('omits `missing` for an agent that holds every required action', async () => {
    const tools = new Map<string, string[]>();
    for (const req of REQUIRES) {
      const [toolId = '', action = ''] = req.split(':');
      tools.set(toolId, [...(tools.get(toolId) ?? []), action]);
    }
    const granted = [...tools].map(([toolId, actions]) => ({
      toolId,
      version: TOOL_VERSION,
      actions,
    }));
    getAgent.mockResolvedValue({ ...registryAgent, tools: granted });
    const { agentList } = await start(true);
    const skill = byKey(await agentList());
    expect(skill).toMatchObject({ enabled: false, source: 'default' });
    expect(skill).not.toHaveProperty('missing');
  });

  it('stores one row on enable and removes it again when set back to the default', async () => {
    const { call, agentList } = await start(true);
    const on = await call('PUT', ofAgent, { enabled: true });
    expect(on.status).toBe(HTTP_OK);
    expect(AgentSkill.parse(await on.json())).toMatchObject({ enabled: true, source: 'user' });
    expect(rows()).toEqual([[AGENT, KEY, true, 'user']]);
    expect(byKey(await agentList())).toMatchObject({ enabled: true, source: 'user' });

    const off = await call('PUT', ofAgent, { enabled: false });
    expect(AgentSkill.parse(await off.json())).toMatchObject({ enabled: false, source: 'default' });
    expect(rows()).toEqual([]);
  });

  it('turns it on for every agent through the user default, and DELETE returns it to off', async () => {
    const { call, list, agentList } = await start(true);
    const put = await call('PUT', byDefault, { enabled: true });
    expect(put.status).toBe(HTTP_OK);
    expect(rows()).toEqual([[null, KEY, true, 'user']]);
    expect(byKey(await list())?.defaultEnabled).toBe(true);
    expect(byKey(await agentList())).toMatchObject({ enabled: true, source: 'default' });

    expect((await call('DELETE', byDefault)).status).toBe(HTTP_NO_CONTENT);
    expect(rows()).toEqual([]);
    expect(byKey(await list())?.defaultEnabled).toBe(false);
    expect(byKey(await agentList())).toMatchObject({ enabled: false, source: 'default' });
  });
});

describe('an opt-in built-in skill with NATIVE_DEVELOPMENT off', () => {
  it('leaves it out of both lists and answers 404 unknown_skill on its routes', async () => {
    const { call, list, agentList } = await start(false);
    expect(byKey(await list())).toBeUndefined();
    expect(byKey(await agentList())).toBeUndefined();
    for (const res of [
      await call('PUT', ofAgent, { enabled: true }),
      await call('PUT', byDefault, { enabled: true }),
      await call('DELETE', byDefault),
    ]) {
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_skill' });
    }
    expect(db.settings).toEqual([]);
  });
});
