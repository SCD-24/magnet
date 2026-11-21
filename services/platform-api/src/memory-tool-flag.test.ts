import type { Client } from '@connectrpc/connect';
import { ToolCatalogList } from '@magnet/api-contract/tool-catalog';
import type { AgentAdmin, ToolAdmin } from '@magnet/guard-proto';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT,
  baseUrl,
  body,
  createAgent,
  getDefinition,
  installHarness,
  post,
  resolveHandle,
  sentSpec,
  start,
} from './agent-create-harness.js';

/** A saved setup key as setups-store makes it: `custom-` and a lowercase ULID. */
const SAVED = `custom-${ulid().toLowerCase()}`;
const TEMPLATE = `custom-${ulid()}`;
const FILES = ulid();
const PLAN_GRANT = { tool_id: 'plan', version: 1, actions: ['show'] };
const FILES_GRANT = { tool_id: FILES, version: 1, actions: ['read'] };
const MEMORY_GRANT = { tool_id: 'memory', version: 1, actions: ['search'] };
const START_VERSION = 3;

interface Grant {
  tool_id: string;
  version: number;
  actions: string[];
}

let active: { version: number; spec: { tools: Grant[] } };

const rows = (r: object[]) => Promise.resolve({ rows: r, rowCount: r.length });
/** The user's stored memory choice for new agents; undefined means no stored row. */
let memoryChoice: boolean | undefined;
/**
 * One custom template whose saved setup carries the memory tool, and the user's stored memory
 * choice; every other read has no rows.
 */
function query(sql: string, p: unknown[] = []) {
  if (sql.includes('FROM runtime.user_agent_templates') && p[0] === TEMPLATE) {
    const texts = { title: 'Researcher', description: '', instructions: 'You look things up.' };
    return rows([{ key: TEMPLATE, builtin: false, ...texts, setup_key: SAVED }]);
  }
  if (sql.includes('FROM runtime.user_setup') && p[0] === SAVED) {
    const setup = { title: 'Recall', description: '', skills: [], sub_agents: true };
    return rows([{ key: SAVED, ...setup, tools: [MEMORY_GRANT] }]);
  }
  if (sql.includes('FROM runtime.user_tool_defaults')) {
    return rows(
      memoryChoice === undefined
        ? []
        : [{ tool_id: 'memory', include_in_new_agents: memoryChoice }],
    );
  }
  if (sql.includes('INSERT INTO runtime.user_tool_defaults')) {
    memoryChoice = p[1] as boolean;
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
const agentAdmin = {
  createAgent,
  resolveHandle,
  getDefinition,
  setAgentTools,
} as unknown as Client<typeof AgentAdmin>;
const getTool = vi.fn(() =>
  Promise.resolve({
    kind: 'mcp',
    status: 'approved',
    lintStatus: 'passed',
    riskClasses: { read: 'read', search: 'read' },
  }),
);
const toolAdmin = { getTool } as unknown as Client<typeof ToolAdmin>;
const extra = { pool, agentAdmin, toolAdmin };

installHarness({ ...extra, nativeDevelopment: false });

let flagOn: HttpServer;
beforeAll(async () => {
  flagOn = await start(true, true, { ...extra, nativeDevelopment: true });
});
afterAll(() => flagOn.close());
beforeEach(() => {
  memoryChoice = undefined;
  active = { version: START_VERSION, spec: { tools: [FILES_GRANT] } };
  setAgentTools.mockClear();
  getDefinition.mockImplementation(() =>
    Promise.resolve({
      version: active.version,
      specJson: new TextEncoder().encode(JSON.stringify(active.spec)),
    }),
  );
});

function send(origin: string, method: string, path: string, json?: unknown): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
}
const putTools = (origin: string, tools: Grant[]) =>
  send(origin, 'PUT', `/v1/agents/${AGENT}/tools`, { tools, expected_version: active.version });
const createFromTemplate = (origin: string) =>
  send(origin, 'POST', '/v1/agents', { handle: 'ada-recall', title: 'Ada', template: TEMPLATE });
const listedIds = async (origin: string): Promise<string[]> => {
  const res = await send(origin, 'GET', '/v1/me/tools');
  return ToolCatalogList.parse(await res.json()).tools.map((t) => t.id);
};
const sentToolIds = (): string[] =>
  (sentSpec() as { tools: { tool_id: string }[] }).tools.map((t) => t.tool_id);
const memoryEntry = async (origin: string) => {
  const res = await send(origin, 'GET', '/v1/me/tools');
  return ToolCatalogList.parse(await res.json()).tools.find((t) => t.id === 'memory');
};
const flagOnOrigin = () => `http://127.0.0.1:${flagOn.port}`;

describe.each([
  ['off', baseUrl],
  ['on', flagOnOrigin],
])('the memory tool while NATIVE_DEVELOPMENT is %s', (_state, origin) => {
  it('GET /v1/me/tools lists memory as a default', async () => {
    expect(await listedIds(origin())).toContain('memory');
    expect(await memoryEntry(origin())).toMatchObject({ default: true, includeInNewAgents: true });
  });

  it('PUT /v1/me/tools/memory saves the user choice', async () => {
    const res = await send(origin(), 'PUT', '/v1/me/tools/memory', { includeInNewAgents: false });
    expect(res.status).toBe(200);
    expect(memoryChoice).toBe(false);
    expect(await memoryEntry(origin())).toMatchObject({ includeInNewAgents: false });
  });

  it('PUT /v1/agents/:id/tools adding memory is saved with the memory grant', async () => {
    expect((await putTools(origin(), [FILES_GRANT, MEMORY_GRANT])).status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
    const sent = (setAgentTools.mock.calls[0] as unknown as [{ tools: { toolId: string }[] }])[0];
    expect(sent.tools.map((t) => t.toolId)).toEqual([FILES, 'memory']);
  });

  it('creating an agent from a template whose setup carries memory gives it memory', async () => {
    expect((await createFromTemplate(origin())).status).toBe(201);
    expect(sentToolIds()).toContain('memory');
  });

  it('a new agent gets memory', async () => {
    expect((await post({ ...body, role: 'custom' }, {}, origin())).status).toBe(201);
    expect(sentToolIds()).toContain('memory');
  });

  it('a new agent gets no memory when the user tool defaults exclude it', async () => {
    memoryChoice = false;
    expect((await post({ ...body, role: 'custom' }, {}, origin())).status).toBe(201);
    expect(sentToolIds()).not.toContain('memory');
  });
});

describe('the plan tool while NATIVE_DEVELOPMENT is off', () => {
  it('PUT /v1/agents/:id/tools adding plan is still refused as a new grant', async () => {
    const res = await putTools(baseUrl(), [FILES_GRANT, PLAN_GRANT]);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'tool_not_available' });
    expect(setAgentTools).not.toHaveBeenCalled();
  });
});
