import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { BUILTIN_SKILL_KEYS } from '@magnet/api-contract/skills';
import { AgentSetupState, BUILTIN_SETUPS, SetupPreview } from '@magnet/api-contract/setups';
import type { BuiltinSetup } from '@magnet/api-contract/setups';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import { createLogger, sendError, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetupDeps } from './setup-skill-rows.js';
import { dispatchSetups } from './setups.js';

const USER = ulid();
const AGENT = ulid();
const FILES = ulid();
const SHELL = ulid();
const [SKILL, USER_SKILL] = BUILTIN_SKILL_KEYS as unknown as [string, string];
const START_VERSION = 3;

const DEV: BuiltinSetup = {
  key: 'dev',
  title: 'Development',
  description: 'Write and run code.',
  tools: [
    { tool_id: FILES, version: 2, actions: ['read', 'write'] },
    { tool_id: SHELL, version: 1, actions: ['run'] },
  ],
  skills: [SKILL],
  settings: { subAgents: true },
  listed: 'flag',
};
/** Adds no tools: applying it changes only the sub-agent setting. */
const SOLO: BuiltinSetup = {
  ...DEV,
  key: 'solo',
  title: 'Solo',
  tools: [],
  skills: [],
  settings: { subAgents: false },
  listed: 'always',
};
const SETUPS = [...BUILTIN_SETUPS, DEV, SOLO];
const DEV_ADDED = [
  { tool_id: FILES, actions: ['write'] },
  { tool_id: SHELL, actions: ['run'] },
];

interface SkillRow {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: 'user' | 'setup';
}
interface Spec {
  tools: { tool_id: string; version: number; actions: string[] }[];
  setup?: { key: string; sub_agents: boolean; added: { tool_id: string; actions: string[] }[] };
}

let skillRows: SkillRow[] = [];
let failRowWrite = false;
let active: { version: number; spec: Spec };
const knownTools = new Set<string>();

/** In-memory runtime.skill_setting of one user; no saved setups; other statements get no rows. */
function fakePool(): pg.Pool {
  const query = vi.fn((sql: string, p: unknown[] = []) => {
    if (sql.startsWith('SELECT agent_id, skill_key')) {
      return Promise.resolve({ rows: skillRows, rowCount: skillRows.length });
    }
    if (sql.startsWith('DELETE FROM runtime.skill_setting')) {
      if (failRowWrite) return Promise.reject(new Error('connection lost'));
      skillRows = skillRows.filter((r) => r.source !== 'setup');
    }
    if (sql.startsWith('INSERT INTO runtime.skill_setting')) {
      const held = new Set(skillRows.map((r) => r.skill_key));
      const keys = (p[2] as string[]).filter((k) => !held.has(k));
      skillRows.push(
        ...keys.map((k): SkillRow => ({
          agent_id: AGENT,
          skill_key: k,
          enabled: true,
          source: 'setup',
        })),
      );
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

const getAgent = vi.fn((r: { agentId: string }) =>
  r.agentId === AGENT
    ? Promise.resolve({ id: AGENT, handle: 'ada', status: 'active', spawnDisabled: false })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const getDefinition = vi.fn(() =>
  Promise.resolve({
    version: active.version,
    specJson: new TextEncoder().encode(JSON.stringify(active.spec)),
  }),
);
interface SetupReq {
  expectedVersion: number;
  tools: { toolId: string; version: number; actions: string[] }[];
  setup?: { key: string; subAgents: boolean; added: { toolId: string; actions: string[] }[] };
}
/** The registry's SetAgentSetup: a version check, then spec.tools and spec.setup replaced. */
const setAgentSetup = vi.fn((r: SetupReq) => {
  if (r.expectedVersion !== active.version) {
    return Promise.reject(new ConnectError('version_conflict', Code.Aborted));
  }
  const tools = r.tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const added = r.setup?.added.map((a) => ({ tool_id: a.toolId, actions: a.actions })) ?? [];
  const setup = r.setup && { key: r.setup.key, sub_agents: r.setup.subAgents, added };
  active = { version: active.version + 1, spec: { tools, ...(setup ? { setup } : {}) } };
  return Promise.resolve({ definition: { version: active.version }, changed: true });
});
const getTool = vi.fn((r: { toolId: string }) =>
  knownTools.has(r.toolId)
    ? Promise.resolve({
        kind: 'mcp',
        status: 'approved',
        lintStatus: 'passed',
        riskClasses: { read: 'read', write: 'read', run: 'read', search: 'read' },
      })
    : Promise.reject(new ConnectError('unknown tool version', Code.NotFound)),
);

const base: SetupDeps = {
  pool: fakePool(),
  agents: { getAgent } as unknown as Client<typeof Agents>,
  agentAdmin: { getDefinition, setAgentSetup } as unknown as Client<typeof AgentAdmin>,
  toolAdmin: { getTool } as unknown as Client<typeof ToolAdmin>,
  nativeDevelopment: true,
  builtinSetups: SETUPS,
};
let deps: SetupDeps = base;
let server: HttpServer;

function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  return (
    dispatchSetups(deps, USER, req, path, res) ?? Promise.resolve(sendError(res, 404, 'x', 'x'))
  );
}

async function call(
  method: string,
  suffix = '',
  body?: unknown,
  agentId = AGENT,
): Promise<[number, Record<string, unknown>]> {
  const res = await fetch(`http://127.0.0.1:${server.port}/v1/agents/${agentId}/setup${suffix}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)];
}
const put = (key: string, version = active.version) =>
  call('PUT', '', { key, expected_version: version });

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({ service: 't', port: 0, host: '127.0.0.1', logger, handler });
});
afterAll(() => server.close());
beforeEach(() => {
  deps = base;
  failRowWrite = false;
  skillRows = [];
  knownTools.clear();
  [FILES, SHELL].forEach((t) => knownTools.add(t));
  active = {
    version: START_VERSION,
    spec: { tools: [{ tool_id: FILES, version: 1, actions: ['read'] }] },
  };
  setAgentSetup.mockClear();
});

describe('GET /v1/agents/:id/setup', () => {
  it('reports General for an agent with no setup, and 404 for an agent that is not the caller', async () => {
    const [status, body] = await call('GET');
    expect(status).toBe(200);
    expect(AgentSetupState.parse(body)).toEqual({
      key: null,
      title: 'General',
      subAgents: true,
      added: [],
      pendingSkills: [],
      staleSkills: [],
      definitionVersion: START_VERSION,
    });
    expect((await call('GET', '', undefined, ulid()))[0]).toBe(404);
    expect((await call('GET', '', undefined, 'nope'))[1]).toMatchObject({ code: 'invalid_id' });
  });

  it('titles a setup that no longer exists by its key', async () => {
    const key = `custom-${ulid().toLowerCase()}`;
    active.spec.setup = { key, sub_agents: false, added: [] };
    expect((await call('GET'))[1]).toMatchObject({ key, title: key, subAgents: false });
  });

  it('answers 503 without the registry admin client', async () => {
    deps = { ...base, agentAdmin: undefined };
    expect(await call('GET')).toEqual([
      503,
      expect.objectContaining({ code: 'agent_admin_unavailable' }),
    ]);
  });
});

describe('GET /v1/agents/:id/setup/preview', () => {
  it('answers 400 without a usable ?key=', async () => {
    expect(await call('GET', '/preview')).toEqual([
      400,
      expect.objectContaining({ code: 'invalid_key' }),
    ]);
    expect((await call('GET', '/preview?key=Not%20A%20Key'))[0]).toBe(400);
    expect((await call('GET', '/preview?key=missing'))[1]).toMatchObject({ code: 'unknown_setup' });
  });

  it('lists what a switch adds, removes and does to the setup skills', async () => {
    await put('dev');
    skillRows.push({ agent_id: AGENT, skill_key: USER_SKILL, enabled: true, source: 'user' });
    const [status, body] = await call('GET', '/preview?key=solo');
    expect(status).toBe(200);
    expect(SetupPreview.parse(body)).toEqual({
      key: 'solo',
      adds: [],
      removes: DEV_ADDED,
      skillsOn: [],
      skillsOff: [SKILL],
      subAgents: false,
      definitionVersion: START_VERSION + 1,
    });
    expect(setAgentSetup).toHaveBeenCalledTimes(1);
  });
});

describe('PUT /v1/agents/:id/setup', () => {
  it('adds the missing grants in one registry write and switches the setup skills on', async () => {
    const [status, body] = await put('dev');
    expect(status).toBe(200);
    expect(AgentSetupState.parse(body)).toEqual({
      key: 'dev',
      title: 'Development',
      subAgents: true,
      added: DEV_ADDED,
      pendingSkills: [],
      staleSkills: [],
      definitionVersion: START_VERSION + 1,
    });
    expect(setAgentSetup).toHaveBeenCalledTimes(1);
    expect(setAgentSetup.mock.calls[0]?.[0]).toEqual({
      userId: USER,
      agentId: AGENT,
      expectedVersion: START_VERSION,
      tools: [
        { toolId: FILES, version: 1, actions: ['read', 'write'] },
        { toolId: SHELL, version: 1, actions: ['run'] },
      ],
      setup: {
        key: 'dev',
        subAgents: true,
        added: DEV_ADDED.map((a) => ({ toolId: a.tool_id, actions: a.actions })),
      },
    });
    expect(skillRows).toEqual([
      { agent_id: AGENT, skill_key: SKILL, enabled: true, source: 'setup' },
    ]);
  });

  it('answers 404 for a setup listed under the flag while the flag is off', async () => {
    deps = { ...base, nativeDevelopment: false };
    expect(await put('dev')).toEqual([404, expect.objectContaining({ code: 'unknown_setup' })]);
    expect(setAgentSetup).not.toHaveBeenCalled();
  });

  it('writes the setup when only the sub-agent setting changes', async () => {
    expect((await put('solo'))[1]).toMatchObject({ key: 'solo', subAgents: false, added: [] });
    expect(setAgentSetup.mock.calls[0]?.[0]).toMatchObject({
      tools: [{ toolId: FILES, version: 1, actions: ['read'] }],
      setup: { key: 'solo', subAgents: false, added: [] },
    });
  });

  it('answers 409 version_conflict for a stale version and 400 for a bad body', async () => {
    const [status, body] = await put('dev', START_VERSION - 1);
    expect([status, body['code']]).toEqual([409, 'version_conflict']);
    expect(skillRows).toEqual([]);
    expect((await call('PUT', '', { key: 'dev' }))[0]).toBe(400);
  });

  it('answers a grant problem as 422 with the tools-route code and writes nothing', async () => {
    knownTools.delete(SHELL);
    expect(await put('dev')).toEqual([422, expect.objectContaining({ code: 'unknown_tool' })]);
    expect(setAgentSetup).not.toHaveBeenCalled();
    deps = { ...base, toolAdmin: undefined };
    expect((await put('dev'))[1]).toMatchObject({ code: 'tool_admin_unavailable' });
  });

  const overLimit = (n: number): string =>
    `an agent can hold at most 120 tool actions; this change would give it ${n}`;

  it.each([
    [117, 'dev', 200, undefined],
    [118, 'dev', 400, overLimit(121)],
    [130, 'dev', 400, overLimit(133)],
    [130, 'solo', 200, undefined],
  ])('holding %i actions, answers setup %s with %i', async (held, key, want, message) => {
    const actions = Array.from({ length: held }, (_, i) => `a${i}`);
    active.spec.tools = [{ tool_id: ulid(), version: 1, actions }];
    const [status, body] = await put(key);
    expect([status, body['message']]).toEqual([want, message]);
    expect(setAgentSetup).toHaveBeenCalledTimes(want === 200 ? 1 : 0);
  });

  it('answers 502 when the skill rows fail, shows them pending, and converges on a repeat', async () => {
    failRowWrite = true;
    expect(await put('dev')).toEqual([
      502,
      expect.objectContaining({ code: 'setup_skills_failed' }),
    ]);
    expect((await call('GET'))[1]).toMatchObject({
      key: 'dev',
      pendingSkills: [SKILL],
      definitionVersion: START_VERSION + 1,
    });
    failRowWrite = false;
    expect((await put('dev'))[1]).toMatchObject({
      key: 'dev',
      added: DEV_ADDED,
      pendingSkills: [],
    });
    expect(active.spec.tools).toEqual([
      { tool_id: FILES, version: 1, actions: ['read', 'write'] },
      { tool_id: SHELL, version: 1, actions: ['run'] },
    ]);
  });
});

describe('DELETE /v1/agents/:id/setup', () => {
  it('answers 400 for a missing or malformed expected_version', async () => {
    for (const q of ['', '?expected_version=', '?expected_version=1.5', '?expected_version=-1']) {
      expect(await call('DELETE', q)).toEqual([
        400,
        expect.objectContaining({ code: 'invalid_expected_version' }),
      ]);
    }
    expect(setAgentSetup).not.toHaveBeenCalled();
  });

  it('removes a setup from an agent still over the action limit', async () => {
    await put('dev');
    const actions = Array.from({ length: 130 }, (_, i) => `a${i}`);
    active.spec.tools.push({ tool_id: ulid(), version: 1, actions });
    expect((await call('DELETE', `?expected_version=${active.version}`))[0]).toBe(200);
    expect(setAgentSetup).toHaveBeenCalledTimes(2);
  });

  it('subtracts exactly what the setup added and keeps the user rows', async () => {
    await put('dev');
    active.spec.tools[1]?.actions.push('search');
    skillRows.push({ agent_id: AGENT, skill_key: USER_SKILL, enabled: false, source: 'user' });
    const [status, body] = await call('DELETE', `?expected_version=${active.version}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ key: null, added: [], definitionVersion: START_VERSION + 2 });
    const sent = setAgentSetup.mock.calls[1]?.[0];
    expect(sent?.setup).toBeUndefined();
    expect(sent?.tools).toEqual([
      { toolId: FILES, version: 1, actions: ['read'] },
      { toolId: SHELL, version: 1, actions: ['search'] },
    ]);
    expect(skillRows).toEqual([
      { agent_id: AGENT, skill_key: USER_SKILL, enabled: false, source: 'user' },
    ]);
  });
});
