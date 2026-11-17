import type { Client } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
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
import { effectiveToolGrants } from './tool-defaults.js';

/** A saved setup key as setups-store makes it: `custom-` and a lowercase ULID. */
const SAVED = `custom-${ulid().toLowerCase()}`;
const TEMPLATE = `custom-${ulid()}`;
const FILES = ulid();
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
/**
 * One custom template whose saved setup carries the memory tool, and a stale stored choice that
 * includes memory in new agents; every other read has no rows.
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
    return rows([{ tool_id: 'memory', include_in_new_agents: true }]);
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
const holdMemory = () => {
  active.spec.tools.push(MEMORY_GRANT);
};
const listedIds = async (origin: string): Promise<string[]> => {
  const res = await send(origin, 'GET', '/v1/me/tools');
  return ToolCatalogList.parse(await res.json()).tools.map((t) => t.id);
};
const sentToolIds = (): string[] =>
  (sentSpec() as { tools: { tool_id: string }[] }).tools.map((t) => t.tool_id);
const defaultIds = DEFAULT_AGENT_TOOLS.map((t) => t.tool_id);

describe('the memory tool while NATIVE_DEVELOPMENT is off', () => {
  it('GET /v1/me/tools does not list memory', async () => {
    const ids = await listedIds(baseUrl());
    expect(ids).toContain('files');
    expect(ids).not.toContain('memory');
  });

  it('PUT /v1/me/tools/memory answers 404 unknown_tool', async () => {
    const res = await send(baseUrl(), 'PUT', '/v1/me/tools/memory', { includeInNewAgents: true });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'unknown_tool' });
  });

  it('gives no memory grant for a stale stored choice, in the grants and in a new agent', async () => {
    expect(effectiveToolGrants(new Map([['memory', true]]))).toEqual(DEFAULT_AGENT_TOOLS);
    expect((await post(body)).status).toBe(201);
    expect(sentToolIds()).toEqual(defaultIds);
  });

  it('PUT /v1/agents/:id/tools adding memory answers 422 tool_not_available and writes nothing', async () => {
    const res = await putTools(baseUrl(), [FILES_GRANT, MEMORY_GRANT]);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: 'tool_not_available',
      message: 'the memory tool is not available in this deployment',
    });
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it('saves the same body for an agent that already holds memory', async () => {
    holdMemory();
    expect((await putTools(baseUrl(), [FILES_GRANT, MEMORY_GRANT])).status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
  });

  it('creating an agent from a template whose setup carries memory answers 422', async () => {
    const res = await createFromTemplate(baseUrl());
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'tool_not_available' });
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe('the memory tool while NATIVE_DEVELOPMENT is on', () => {
  const on = () => `http://127.0.0.1:${flagOn.port}`;

  it('PUT /v1/agents/:id/tools adding memory is saved with the memory grant', async () => {
    expect((await putTools(on(), [FILES_GRANT, MEMORY_GRANT])).status).toBe(200);
    expect(setAgentTools).toHaveBeenCalledOnce();
    const sent = (setAgentTools.mock.calls[0] as unknown as [{ tools: { toolId: string }[] }])[0];
    expect(sent.tools.map((t) => t.toolId)).toEqual([FILES, 'memory']);
  });

  it('creating an agent from a template whose setup carries memory gives it memory', async () => {
    expect((await createFromTemplate(on())).status).toBe(201);
    expect(sentToolIds()).toContain('memory');
  });

  it('is still not a new-agent default and still not listed by GET /v1/me/tools', async () => {
    expect((await post({ ...body, role: 'custom' }, {}, on())).status).toBe(201);
    expect(sentToolIds()).toEqual(defaultIds);
    expect(await listedIds(on())).not.toContain('memory');
  });
});
