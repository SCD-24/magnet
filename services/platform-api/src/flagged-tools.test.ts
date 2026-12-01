import type { Client } from '@connectrpc/connect';
import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import type { AgentAdmin, ToolAdmin } from '@magnet/guard-proto';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT,
  baseUrl,
  createAgent,
  getDefinition,
  installHarness,
  resolveHandle,
  start,
} from './agent-create-harness.js';
import { newFlaggedTools } from './flagged-tools.js';

/** A saved setup key as setups-store makes it: `custom-` and a lowercase ULID. */
const SAVED = `custom-${ulid().toLowerCase()}`;
const TEMPLATE = `custom-${ulid()}`;
const FILES = ulid();
const FILES_GRANT = { tool_id: FILES, version: 1, actions: ['read'] };
const PLAN_GRANT = { tool_id: 'plan', version: 1, actions: ['update'] };
const WORK_ITEM_GRANT = { tool_id: 'work_item', version: 1, actions: ['show', 'list'] };
const ASK_USER_GRANT = { tool_id: 'ask_user', version: 1, actions: ['ask'] };
const START_VERSION = 3;

interface Grant {
  tool_id: string;
  version: number;
  actions: string[];
}
interface Spec {
  tools: Grant[];
  setup?: { key: string; sub_agents: boolean; added: { tool_id: string; actions: string[] }[] };
}
interface SetupReq {
  tools: { toolId: string; version: number; actions: string[] }[];
  setup?: { key: string; subAgents: boolean; added: { toolId: string; actions: string[] }[] };
}

let active: { version: number; spec: Spec };

const rows = (r: object[]) => Promise.resolve({ rows: r, rowCount: r.length });
/** One custom template whose saved setup carries the plan tool; every other read has no rows. */
function query(sql: string, p: unknown[] = []) {
  if (sql.includes('FROM runtime.user_agent_templates') && p[0] === TEMPLATE) {
    const texts = { title: 'Planner', description: '', instructions: 'You plan.' };
    return rows([{ key: TEMPLATE, builtin: false, ...texts, setup_key: SAVED }]);
  }
  if (sql.includes('FROM runtime.user_setup') && p[0] === SAVED) {
    const setup = { title: 'Plans', description: '', skills: [], sub_agents: true };
    return rows([{ key: SAVED, ...setup, tools: [PLAN_GRANT] }]);
  }
  return rows([]);
}
const pool = { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;

const setAgentTools = vi.fn(() =>
  Promise.resolve({
    agent: { id: AGENT, handle: '@ada', status: 'active', activeDefinitionVersion: 4 },
    definition: { version: 4 },
    changed: true,
  }),
);
/** The registry's SetAgentSetup: spec.tools and spec.setup replaced. */
const setAgentSetup = vi.fn((r: SetupReq) => {
  const tools = r.tools.map((t) => ({ tool_id: t.toolId, version: t.version, actions: t.actions }));
  const added = r.setup?.added.map((a) => ({ tool_id: a.toolId, actions: a.actions })) ?? [];
  const setup = r.setup && { key: r.setup.key, sub_agents: r.setup.subAgents, added };
  active = { version: active.version + 1, spec: { tools, ...(setup ? { setup } : {}) } };
  return Promise.resolve({ definition: { version: active.version }, changed: true });
});
const agentAdmin = {
  createAgent,
  resolveHandle,
  getDefinition,
  setAgentTools,
  setAgentSetup,
} as unknown as Client<typeof AgentAdmin>;
/** The first-party seed's risk classes for the tool asked for; a custom tool keeps read and update. */
const getTool = vi.fn((r: { toolId: string }) =>
  Promise.resolve({
    kind: 'mcp',
    status: 'approved',
    lintStatus: 'passed',
    riskClasses: FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === r.toolId)?.riskClasses ?? {
      read: 'read',
      update: 'read',
    },
  }),
);
/** No MCP server lists a first-party tool, so its write grants pass the connection check. */
const listMcpServers = vi.fn(() => Promise.resolve({ servers: [] }));
const toolAdmin = { getTool, listMcpServers } as unknown as Client<typeof ToolAdmin>;
const extra = { pool, agentAdmin, toolAdmin };

installHarness({ ...extra, nativeDevelopment: false });

let flagOn: HttpServer;
beforeAll(async () => {
  flagOn = await start(true, true, { ...extra, nativeDevelopment: true });
});
afterAll(() => flagOn.close());
beforeEach(() => {
  active = { version: START_VERSION, spec: { tools: [FILES_GRANT] } };
  setAgentTools.mockClear();
  setAgentSetup.mockClear();
  getDefinition.mockImplementation(() =>
    Promise.resolve({
      version: active.version,
      specJson: new TextEncoder().encode(JSON.stringify(active.spec)),
    }),
  );
});

function send(origin: string, method: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
const putTools = (origin: string, tools: Grant[]) =>
  send(origin, 'PUT', `/v1/agents/${AGENT}/tools`, { tools, expected_version: active.version });
const putSetup = (origin: string) =>
  send(origin, 'PUT', `/v1/agents/${AGENT}/setup`, {
    key: SAVED,
    expected_version: active.version,
  });
const createFromTemplate = (origin: string) =>
  send(origin, 'POST', '/v1/agents', { handle: 'ada-plans', title: 'Ada', template: TEMPLATE });
const holdPlan = () => {
  active.spec.tools.push(PLAN_GRANT);
};
const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code;

describe('newFlaggedTools', () => {
  it('lists a setup-only tool the agent lacks, and nothing for one it holds or no body names', () => {
    expect(newFlaggedTools([FILES_GRANT], [FILES_GRANT, PLAN_GRANT])).toEqual(['plan']);
    expect(newFlaggedTools([PLAN_GRANT], [FILES_GRANT, PLAN_GRANT])).toEqual([]);
    expect(newFlaggedTools([PLAN_GRANT], [FILES_GRANT])).toEqual([]);
    expect(newFlaggedTools([FILES_GRANT], [FILES_GRANT, WORK_ITEM_GRANT])).toEqual([]);
  });
});

describe('while NATIVE_DEVELOPMENT is off', () => {
  it('PUT /v1/agents/:id/tools adding work_item saves it: work_item is a default tool, not flagged', async () => {
    const res = await putTools(baseUrl(), [FILES_GRANT, WORK_ITEM_GRANT]);
    expect(res.status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
  });

  it('PUT /v1/agents/:id/tools adding ask_user saves it: ask_user is opt-in, not flagged (#958)', async () => {
    const res = await putTools(baseUrl(), [FILES_GRANT, ASK_USER_GRANT]);
    expect(res.status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
    expect(getDefinition).not.toHaveBeenCalled();
  });

  it('PUT /v1/agents/:id/tools adding plan answers 422 tool_not_available and writes nothing', async () => {
    const res = await putTools(baseUrl(), [FILES_GRANT, PLAN_GRANT]);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: 'tool_not_available',
      message: 'the plan tool is not available in this deployment',
    });
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it('saves the same body for an agent that already holds plan', async () => {
    holdPlan();
    expect((await putTools(baseUrl(), [FILES_GRANT, PLAN_GRANT])).status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
  });

  it('reads no definition for a body without plan', async () => {
    expect((await putTools(baseUrl(), [FILES_GRANT])).status).toBe(200);
    expect(getDefinition).not.toHaveBeenCalled();
    expect(setAgentTools).toHaveBeenCalledOnce();
  });

  it('PUT /v1/agents/:id/setup to a saved setup that carries plan answers 422', async () => {
    const res = await putSetup(baseUrl());
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe('tool_not_available');
    expect(setAgentSetup).not.toHaveBeenCalled();
  });

  it('creating an agent from a template whose setup carries plan answers 422', async () => {
    const res = await createFromTemplate(baseUrl());
    expect(res.status).toBe(422);
    expect(await codeOf(res)).toBe('tool_not_available');
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe('while NATIVE_DEVELOPMENT is on', () => {
  const on = () => `http://127.0.0.1:${flagOn.port}`;

  it.each([
    ['PUT /v1/agents/:id/tools adding plan', () => putTools(on(), [FILES_GRANT, PLAN_GRANT]), 200],
    [
      'PUT /v1/agents/:id/tools for an agent holding plan',
      async () => {
        holdPlan();
        return putTools(on(), [FILES_GRANT, PLAN_GRANT]);
      },
      200,
    ],
    ['PUT /v1/agents/:id/setup to a setup that carries plan', () => putSetup(on()), 200],
    ['a create from a template whose setup carries plan', () => createFromTemplate(on()), 201],
  ])('%s succeeds', async (_, call, status) => {
    expect((await call()).status).toBe(status);
  });
});
