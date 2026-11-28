import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { BUILTIN_SKILL_KEYS, NATIVE_DEVELOPMENT_SKILL_KEYS } from '@magnet/api-contract/skills';
import {
  BUILTIN_SETUPS,
  CustomSetupKey,
  MAX_SAVED_SETUPS,
  SETUP_SKILLS_MAX,
  SETUP_TOOLS_MAX,
  SetupItem,
  SetupList,
} from '@magnet/api-contract/setups';
import type { BuiltinSetup } from '@magnet/api-contract/setups';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { createLogger, sendError, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import type { SetupDeps } from './setup-skill-rows.js';
import { dispatchSetups } from './setups.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const SHELL = ulid();
const [SKILL_ON, SKILL_OFF, SKILL_DEFAULT] = BUILTIN_SKILL_KEYS as unknown as [
  string,
  string,
  string,
];
const DEFAULTS = DEFAULT_AGENT_TOOLS.map((t) => ({ ...t, actions: [...t.actions] }));
const SHELL_GRANT = { tool_id: SHELL, version: 2, actions: ['run'] };
const AGENT_TOOLS = [...DEFAULTS.slice(0, 1), SHELL_GRANT];
const DEV: BuiltinSetup = {
  key: 'dev',
  title: 'Development',
  description: 'Write and run code.',
  tools: [SHELL_GRANT],
  skills: [SKILL_ON],
  settings: { subAgents: true },
  listed: 'flag',
};

interface Row {
  key: string;
  title: string;
  description: string;
  tools: unknown;
  skills: string[];
  sub_agents: boolean;
}
/** Parameters of the store's INSERT: key, title, description, tools JSON, skills, sub-agents. */
type InsertParams = [string, string, string, string, string[], boolean];
const store = new Map<string, Row>();
const SKILL_ROWS = [
  { agent_id: null, skill_key: SKILL_DEFAULT, enabled: true, source: 'user' },
  { agent_id: AGENT, skill_key: SKILL_OFF, enabled: false, source: 'user' },
  { agent_id: AGENT, skill_key: SKILL_ON, enabled: true, source: 'setup' },
];
/** The skill rows the fake answers; a test may swap them, beforeEach restores SKILL_ROWS. */
let skillRows = SKILL_ROWS;

/**
 * In-memory runtime.user_setup of one user (rows in insertion order) and the skill rows of
 * AGENT; every other statement (transaction control, lock, tool defaults) gets no rows.
 */
function fakePool(): pg.Pool {
  const result = (rows: unknown[]) => Promise.resolve({ rows, rowCount: rows.length });
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    const key = p[0] as string;
    if (sql.startsWith('SELECT agent_id, skill_key')) return result(skillRows);
    if (sql.includes('count(*)')) return result([{ n: store.size }]);
    if (sql.startsWith('SELECT key') && sql.includes('key = $1')) {
      return result([...store.values()].filter((r) => r.key === key));
    }
    if (sql.startsWith('SELECT key')) return result([...store.values()]);
    if (sql.startsWith('INSERT INTO runtime.user_setup')) {
      const [, title, description, tools, skills, subAgents] = p as InsertParams;
      const row = { key, title, description, tools: JSON.parse(tools) as unknown };
      store.set(key, { ...row, skills, sub_agents: subAgents });
    }
    if (sql.startsWith('DELETE FROM runtime.user_setup')) {
      return Promise.resolve({ rows: [], rowCount: store.delete(key) ? 1 : 0 });
    }
    return result([]);
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const getAgent = vi.fn((r: { agentId: string }) =>
  r.agentId === AGENT
    ? Promise.resolve({ id: AGENT, handle: 'ada', status: 'active', spawnDisabled: true })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const definition = (tools: unknown[]) => ({
  version: 3,
  specJson: new TextEncoder().encode(JSON.stringify({ tools })),
});
const getDefinition = vi.fn(() => Promise.resolve(definition(AGENT_TOOLS)));
/** `n` distinct grants of the agent. */
const grants = (n: number) =>
  Array.from({ length: n }, () => ({ tool_id: ulid(), version: 1, actions: ['run'] }));
/** `n` enabled agent-level skill rows. */
const enabledSkills = (n: number) =>
  Array.from({ length: n }, (_, i) => {
    return { agent_id: AGENT, skill_key: `skill-${i}`, enabled: true, source: 'user' };
  });
const base: SetupDeps = {
  pool: fakePool(),
  agents: { getAgent } as unknown as Client<typeof Agents>,
  agentAdmin: { getDefinition } as unknown as Client<typeof AgentAdmin>,
  nativeDevelopment: false,
  builtinSetups: [...BUILTIN_SETUPS, DEV],
};
let deps: SetupDeps = base;
let server: HttpServer;
let routed: HttpServer;

function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  return (
    dispatchSetups(deps, USER, req, path, res) ?? Promise.resolve(sendError(res, 404, 'x', 'x'))
  );
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  s = server,
): Promise<[number, Record<string, unknown>]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)];
}
const list = async () => SetupList.parse((await call('GET', '/v1/me/setups'))[1]).setups;
const save = (fromAgent = AGENT, title = 'Mine') =>
  call('POST', '/v1/me/setups', { title, description: '', fromAgent });

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  const options = { port: 0, host: '127.0.0.1', logger };
  server = await startHttpServer({ ...options, service: 't', handler });
  const { pool, agents, agentAdmin } = base;
  routed = await startHttpServer({
    ...options,
    service: 'platform-api',
    handler: createRoutes({
      ...{ verifier: stubVerifier, userDirectory: stubDirectory({ a: USER }, AGENT) },
      ...{ agents, agentAdmin, pool, webOrigin: 'https://app.example' },
    }),
  });
});
afterAll(() => Promise.all([server.close(), routed.close()]));
beforeEach(() => {
  deps = base;
  store.clear();
  skillRows = SKILL_ROWS;
});

describe('GET /v1/me/setups', () => {
  it('lists General with the new-agent defaults and hides a flag setup while the flag is off', async () => {
    expect(await list()).toEqual([
      {
        key: 'general',
        builtin: true,
        title: 'General',
        description: BUILTIN_SETUPS[0]?.description,
        tools: DEFAULTS,
        skills: [],
        subAgents: true,
        adds: [],
      },
    ]);
  });

  it('shows the flag setup while the flag is on, with what it adds over the defaults', async () => {
    deps = { ...base, nativeDevelopment: true };
    const dev = (await list()).find((s) => s.key === 'dev');
    expect(dev).toMatchObject({
      key: 'dev',
      builtin: true,
      tools: [SHELL_GRANT],
      skills: [SKILL_ON],
    });
    expect(dev?.adds).toEqual([{ tool_id: SHELL, actions: ['run'] }]);
  });

  it('is served through the platform routes, which read the setup query from the URL', async () => {
    const [status, body] = await call('GET', '/v1/me/setups', undefined, routed);
    expect(status).toBe(200);
    expect(SetupList.parse(body).setups.map((s) => s.key)).toEqual(['general']);
    const preview = `/v1/agents/${AGENT}/setup/preview`;
    expect((await call('GET', preview, undefined, routed))[1]).toMatchObject({
      code: 'invalid_key',
    });
    expect((await call('GET', `${preview}?key=general`, undefined, routed))[0]).toBe(200);
  });
});

describe('POST /v1/me/setups', () => {
  it('saves the agent tools, its enabled agent-level skills and its sub-agent setting', async () => {
    const [status, body] = await save();
    expect(status).toBe(201);
    const item = SetupItem.parse(body);
    expect(CustomSetupKey.safeParse(item.key).success).toBe(true);
    expect(item).toEqual({
      key: item.key,
      builtin: false,
      title: 'Mine',
      description: '',
      tools: AGENT_TOOLS,
      skills: [SKILL_ON],
      subAgents: false,
      adds: [{ tool_id: SHELL, actions: ['run'] }],
    });
    expect(await list()).toEqual([expect.objectContaining({ key: 'general' }), item]);
  });

  it('answers 404 for an agent that is not the caller, 400 for a bad body, 503 without admin', async () => {
    expect(await save(ulid())).toEqual([404, expect.objectContaining({ code: 'not_found' })]);
    expect(
      (await call('POST', '/v1/me/setups', { title: '', description: '', fromAgent: AGENT }))[0],
    ).toBe(400);
    deps = { ...base, agentAdmin: undefined };
    expect((await save())[1]).toMatchObject({ code: 'agent_admin_unavailable' });
    expect(store.size).toBe(0);
  });

  it('answers 409 setup_limit once the caller has the most saved setups', async () => {
    for (let i = 0; i < MAX_SAVED_SETUPS; i += 1) expect((await save(AGENT, `S${i}`))[0]).toBe(201);
    expect(await save()).toEqual([409, expect.objectContaining({ code: 'setup_limit' })]);
    expect(store.size).toBe(MAX_SAVED_SETUPS);
  });
});

describe('POST /v1/me/setups size limits', () => {
  it('answers 422 setup_too_large naming the tools limit for an agent over it', async () => {
    getDefinition.mockResolvedValueOnce(definition(grants(SETUP_TOOLS_MAX + 1)));
    const [status, body] = await save();
    expect(status).toBe(422);
    expect(body).toMatchObject({ code: 'setup_too_large' });
    expect(body.message).toMatch(new RegExp(`at most ${SETUP_TOOLS_MAX} tools`));
    expect(store.size).toBe(0);
  });

  it('answers 422 setup_too_large naming the skills limit for an agent over it', async () => {
    skillRows = enabledSkills(SETUP_SKILLS_MAX + 1);
    const [status, body] = await save();
    expect(status).toBe(422);
    expect(body).toMatchObject({ code: 'setup_too_large' });
    expect(body.message).toMatch(new RegExp(`at most ${SETUP_SKILLS_MAX} skills`));
    expect(store.size).toBe(0);
  });

  it('saves an agent exactly at both limits', async () => {
    getDefinition.mockResolvedValueOnce(definition(grants(SETUP_TOOLS_MAX)));
    skillRows = enabledSkills(SETUP_SKILLS_MAX);
    const [status, body] = await save();
    expect(status).toBe(201);
    const item = SetupItem.parse(body);
    expect([item.tools.length, item.skills.length]).toEqual([SETUP_TOOLS_MAX, SETUP_SKILLS_MAX]);
  });

  it('leaves hidden skill keys out of the count and the stored list while NATIVE_DEVELOPMENT is off', async () => {
    const visible = Array.from({ length: 18 }, (_, i) => `visible-${i}`);
    skillRows = [...NATIVE_DEVELOPMENT_SKILL_KEYS, ...visible].map((key) => {
      return { agent_id: AGENT, skill_key: key, enabled: true, source: 'setup' };
    });
    const [status, body] = await save();
    expect(status).toBe(201);
    expect(SetupItem.parse(body).skills).toEqual(visible);
    expect([...store.values()].map((r) => r.skills)).toEqual([visible]);
  });

  it('counts hidden skill keys against the limit while NATIVE_DEVELOPMENT is on', async () => {
    deps = { ...base, nativeDevelopment: true };
    const visible = Array.from({ length: 18 }, (_, i) => `visible-${i}`);
    skillRows = [...NATIVE_DEVELOPMENT_SKILL_KEYS, ...visible].map((key) => {
      return { agent_id: AGENT, skill_key: key, enabled: true, source: 'setup' };
    });
    const [status, body] = await save();
    expect(status).toBe(422);
    expect(body).toMatchObject({ code: 'setup_too_large' });
    expect(body.message).toMatch(new RegExp(`at most ${SETUP_SKILLS_MAX} skills`));
    expect(store.size).toBe(0);
  });
});

describe('DELETE /v1/me/setups/:key', () => {
  it('removes a saved setup once and answers 404 for a missing or built-in key', async () => {
    const key = SetupItem.parse((await save())[1]).key;
    expect((await call('DELETE', `/v1/me/setups/${key}`))[0]).toBe(204);
    expect(await call('DELETE', `/v1/me/setups/${key}`)).toEqual([
      404,
      expect.objectContaining({ code: 'unknown_setup' }),
    ]);
    expect((await call('DELETE', '/v1/me/setups/general'))[1]).toMatchObject({
      code: 'unknown_setup',
    });
  });
});
