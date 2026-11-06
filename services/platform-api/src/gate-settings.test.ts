import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents, PolicyGuard, ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const AGENT = ulid();
const SILENT = ulid();
const TOKEN = 'good-a';
const BUNDLE_ID = '6a1f7c1e-0000-4000-8000-000000000001';

const guardFns = {
  getGateSwitches: vi.fn(),
  setSkipAll: vi.fn(),
  setAgentOverride: vi.fn(),
  setAgentSkipAll: vi.fn(),
  listDestinationAllow: vi.fn(),
  addDestinationAllow: vi.fn(),
  removeDestinationAllow: vi.fn(),
  listDestinationBundles: vi.fn(),
  addDestinationBundle: vi.fn(),
  editDestinationBundle: vi.fn(),
  removeDestinationBundle: vi.fn(),
  setDestinationBundleAllowed: vi.fn(),
  grantRunDestinations: vi.fn(),
};
const guard = guardFns as unknown as Client<typeof PolicyGuard>;
const listAgents = vi.fn();
const getDefinition = vi.fn();
const getTool = vi.fn();
const query = vi.fn();
const pool = {
  connect: () => Promise.resolve({ query, release: vi.fn() }),
} as unknown as pg.Pool;
let server: HttpServer;
let bare: HttpServer;

const serve = (withClients: boolean): Promise<HttpServer> =>
  startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }),
      agents: { listAgents } as unknown as Client<typeof Agents>,
      pool,
      webOrigin: 'https://app.example',
      guard: withClients ? guard : undefined,
      agentAdmin: withClients
        ? ({ getDefinition } as unknown as Client<typeof AgentAdmin>)
        : undefined,
      toolAdmin: withClients ? ({ getTool } as unknown as Client<typeof ToolAdmin>) : undefined,
    }),
  });

function call(path: string, method = 'GET', body?: unknown, s = server): Promise<Response> {
  return fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const refuse = (code: Code, message: string) => new ConnectError(message, code);

function tool(kind: string, name: string, allowed: string[] | undefined, status = 'approved') {
  const schema = allowed === undefined ? {} : { allowed_domains: allowed };
  return {
    kind,
    name,
    status,
    schemaJson: new TextEncoder().encode(JSON.stringify(schema)),
  };
}

function specOf(...ids: string[]) {
  const tools = ids.map((tool_id) => ({ tool_id, version: 1, actions: [] }));
  return { version: 1, specJson: new TextEncoder().encode(JSON.stringify({ tools })) };
}

beforeAll(async () => {
  server = await serve(true);
  bare = await serve(false);
});

afterAll(async () => {
  await server.close();
  await bare.close();
});

beforeEach(() => {
  vi.resetAllMocks();
});

describe('GET /v1/gate/status', () => {
  it('relays the mode and switches with the caller token', async () => {
    guardFns.getGateSwitches.mockResolvedValue({
      skipAll: true,
      overrideAgentIds: [AGENT],
      skipAllAgentIds: [SILENT],
      gateMode: 'shadow',
    });
    const res = await call('/v1/gate/status');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      mode: 'shadow',
      skipAll: true,
      overrideAgentIds: [AGENT],
      skipAllAgentIds: [SILENT],
    });
    expect(guardFns.getGateSwitches).toHaveBeenCalledWith({ userOidcToken: TOKEN });
  });

  it('answers an unknown mode as off', async () => {
    guardFns.getGateSwitches.mockResolvedValue({
      skipAll: false,
      overrideAgentIds: [],
      gateMode: '',
    });
    const res = await call('/v1/gate/status');
    expect(((await res.json()) as { mode: string }).mode).toBe('off');
  });

  it('answers 502 without a guard, and 401 without a token', async () => {
    expect((await call('/v1/gate/status', 'GET', undefined, bare)).status).toBe(502);
    const res = await fetch(`http://127.0.0.1:${server.port}/v1/gate/status`);
    expect(res.status).toBe(401);
    expect(guardFns.getGateSwitches).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/gate/skip-all', () => {
  it('relays the switch, and a missing step-up as 403 step_up_required', async () => {
    guardFns.setSkipAll.mockRejectedValue(refuse(Code.FailedPrecondition, 'step_up_required'));
    const refused = await call('/v1/gate/skip-all', 'PUT', { enabled: true });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ code: 'step_up_required' });
    guardFns.setSkipAll.mockResolvedValue({ enabled: false });
    const off = await call('/v1/gate/skip-all', 'PUT', { enabled: false });
    await expect(off.json()).resolves.toEqual({ enabled: false });
    expect(guardFns.setSkipAll).toHaveBeenLastCalledWith({ userOidcToken: TOKEN, enabled: false });
  });

  it('refuses a body that is not a boolean', async () => {
    expect((await call('/v1/gate/skip-all', 'PUT', { enabled: 'yes' })).status).toBe(400);
    expect(guardFns.setSkipAll).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/gate/agents/:id/override', () => {
  it('relays one agent, and maps another users agent to 404', async () => {
    guardFns.setAgentOverride.mockResolvedValue({ enabled: true });
    const ok = await call(`/v1/gate/agents/${AGENT}/override`, 'PUT', { enabled: true });
    await expect(ok.json()).resolves.toEqual({ enabled: true });
    expect(guardFns.setAgentOverride).toHaveBeenCalledWith({
      userOidcToken: TOKEN,
      agentId: AGENT,
      enabled: true,
    });
    guardFns.setAgentOverride.mockRejectedValue(refuse(Code.NotFound, 'agent_not_found'));
    const missing = await call(`/v1/gate/agents/${AGENT}/override`, 'PUT', { enabled: true });
    expect(missing.status).toBe(404);
    expect((await call('/v1/gate/agents/nope/override', 'PUT', { enabled: true })).status).toBe(
      400,
    );
  });
});

describe('PUT /v1/gate/agents/:id/skip-all', () => {
  it('relays one agent switch with the caller token', async () => {
    guardFns.setAgentSkipAll.mockResolvedValue({ enabled: true });
    const ok = await call(`/v1/gate/agents/${AGENT}/skip-all`, 'PUT', { enabled: true });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ enabled: true });
    expect(guardFns.setAgentSkipAll).toHaveBeenCalledWith({
      userOidcToken: TOKEN,
      agentId: AGENT,
      enabled: true,
    });
  });

  it('maps a missing step-up to 403 step_up_required, and another users agent to 404', async () => {
    guardFns.setAgentSkipAll.mockRejectedValue(refuse(Code.FailedPrecondition, 'step_up_required'));
    const refused = await call(`/v1/gate/agents/${AGENT}/skip-all`, 'PUT', { enabled: true });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({ code: 'step_up_required' });
    guardFns.setAgentSkipAll.mockRejectedValue(refuse(Code.NotFound, 'agent_not_found'));
    const missing = await call(`/v1/gate/agents/${AGENT}/skip-all`, 'PUT', { enabled: true });
    expect(missing.status).toBe(404);
  });

  it('refuses a non-ULID id and a body that is not a boolean before the guard', async () => {
    expect((await call('/v1/gate/agents/nope/skip-all', 'PUT', { enabled: true })).status).toBe(
      400,
    );
    expect(
      (await call(`/v1/gate/agents/${AGENT}/skip-all`, 'PUT', { enabled: 'yes' })).status,
    ).toBe(400);
    expect(guardFns.setAgentSkipAll).not.toHaveBeenCalled();
  });
});

describe('allowlist routes', () => {
  it('lists, adds and removes', async () => {
    const entry = { id: BUNDLE_ID, agentId: '', host: 'a.example.com', source: 'user' };
    guardFns.listDestinationAllow.mockResolvedValue({ entries: [entry] });
    await expect((await call('/v1/gate/allowlist')).json()).resolves.toEqual({
      entries: [{ id: BUNDLE_ID, agentId: null, host: 'a.example.com', source: 'user' }],
    });
    guardFns.addDestinationAllow.mockResolvedValue(entry);
    const added = await call('/v1/gate/allowlist', 'POST', { host: 'a.example.com' });
    expect(added.status).toBe(200);
    expect(guardFns.addDestinationAllow).toHaveBeenCalledWith({
      userOidcToken: TOKEN,
      agentId: '',
      host: 'a.example.com',
    });
    guardFns.removeDestinationAllow.mockResolvedValue({});
    expect((await call(`/v1/gate/allowlist/${BUNDLE_ID}`, 'DELETE')).status).toBe(204);
  });

  it('keeps the guard reason for a wildcard', async () => {
    guardFns.addDestinationAllow.mockRejectedValue(refuse(Code.InvalidArgument, 'host_not_exact'));
    const res = await call('/v1/gate/allowlist', 'POST', { host: '*.amazonaws.com' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: 'host_not_exact' });
  });
});

describe('bundle routes', () => {
  const bundle = { id: BUNDLE_ID, name: 'Docs', hosts: ['a.example.com'], allowed: false };

  it('lists, adds, edits, allows and removes', async () => {
    guardFns.listDestinationBundles.mockResolvedValue({ bundles: [bundle] });
    await expect((await call('/v1/gate/bundles')).json()).resolves.toEqual({ bundles: [bundle] });
    guardFns.addDestinationBundle.mockResolvedValue(bundle);
    const body = { name: 'Docs', hosts: ['a.example.com'] };
    expect((await call('/v1/gate/bundles', 'POST', body)).status).toBe(200);
    guardFns.editDestinationBundle.mockResolvedValue(bundle);
    expect((await call(`/v1/gate/bundles/${BUNDLE_ID}`, 'PUT', body)).status).toBe(200);
    expect(guardFns.editDestinationBundle).toHaveBeenCalledWith({
      userOidcToken: TOKEN,
      id: BUNDLE_ID,
      ...body,
    });
    guardFns.setDestinationBundleAllowed.mockResolvedValue({ ...bundle, allowed: true });
    const allowed = await call(`/v1/gate/bundles/${BUNDLE_ID}/allowed`, 'PUT', { allowed: true });
    await expect(allowed.json()).resolves.toMatchObject({ allowed: true });
    guardFns.removeDestinationBundle.mockResolvedValue({});
    expect((await call(`/v1/gate/bundles/${BUNDLE_ID}`, 'DELETE')).status).toBe(204);
  });

  it('maps a taken name to 409', async () => {
    guardFns.addDestinationBundle.mockRejectedValue(
      refuse(Code.AlreadyExists, 'bundle_name_taken'),
    );
    const res = await call('/v1/gate/bundles', 'POST', { name: 'D', hosts: ['a.example.com'] });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: 'bundle_name_taken' });
  });
});

describe('pre-flight routes', () => {
  it('writes run grants through the guard', async () => {
    const out = { agentId: AGENT, runId: 'RUN', hosts: ['a.example.com'] };
    guardFns.grantRunDestinations.mockResolvedValue(out);
    const taskId = ulid();
    const body = { taskId, hosts: ['a.example.com'] };
    const res = await call('/v1/gate/run-grants', 'POST', body);
    await expect(res.json()).resolves.toEqual(out);
    expect(guardFns.grantRunDestinations).toHaveBeenCalledWith({ userOidcToken: TOKEN, ...body });
  });

  it('keeps the guard reason when a grant cannot be written', async () => {
    guardFns.grantRunDestinations.mockRejectedValue(refuse(Code.FailedPrecondition, 'run_ended'));
    const body = { taskId: ulid(), hosts: ['a.example.com'] };
    const res = await call('/v1/gate/run-grants', 'POST', body);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ code: 'run_ended' });
  });

  it('reads the run of a task under the caller, and 404s one it cannot see', async () => {
    query.mockResolvedValue({ rows: [] });
    const taskId = ulid();
    expect((await call(`/v1/gate/tasks/${taskId}/run`)).status).toBe(404);
    query.mockResolvedValue({
      rows: [{ run_id: 'RUN', owner_agent_id: AGENT, status: 'running' }],
    });
    const res = await call(`/v1/gate/tasks/${taskId}/run`);
    await expect(res.json()).resolves.toEqual({ runId: 'RUN', agentId: AGENT, open: true });
    expect((await call('/v1/gate/tasks/nope/run')).status).toBe(400);
  });
});

describe('GET /v1/gate/outbound', () => {
  const page = (agents: { id: string; handle: string }[]) => ({ agents, nextPageToken: '' });

  beforeEach(() => {
    listAgents.mockResolvedValue(
      page([
        { id: AGENT, handle: 'ada' },
        { id: SILENT, handle: 'quiet' },
      ]),
    );
    getTool.mockImplementation(({ toolId }: { toolId: string }) => {
      const catalogue: Record<string, ReturnType<typeof tool>> = {
        web_fetch: tool('builtin', 'Web fetch', ['*']),
        web_search: tool('builtin', 'Web search', ['api.search.brave.com']),
        files: tool('builtin', 'Files', ['internal:files']),
        computer: tool('builtin', 'Computer', ['internal:computer']),
        crm: tool('http', 'CRM', ['api.crm.example']),
        mcp: tool('http', 'Docs MCP', undefined),
        gone: tool('http', 'Gone', ['x.example'], 'revoked'),
      };
      const found = catalogue[toolId];
      return found ? Promise.resolve(found) : Promise.reject(refuse(Code.NotFound, 'nf'));
    });
  });

  it('lists each outbound tool per agent and leaves out agents with none', async () => {
    getDefinition.mockImplementation(({ agentId }: { agentId: string }) =>
      Promise.resolve(
        agentId === AGENT
          ? specOf('web_fetch', 'web_search', 'files', 'computer', 'crm', 'mcp', 'gone', 'unknown')
          : specOf('files'),
      ),
    );
    const res = await call('/v1/gate/outbound');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      agents: [
        {
          agentId: AGENT,
          handle: 'ada',
          tools: [
            { toolId: 'web_fetch', name: 'Web fetch', connector: false, hosts: [], anySite: true },
            {
              toolId: 'web_search',
              name: 'Web search',
              connector: false,
              hosts: ['api.search.brave.com'],
              anySite: false,
            },
            { toolId: 'computer', name: 'Computer', connector: false, hosts: [], anySite: true },
            {
              toolId: 'crm',
              name: 'CRM',
              connector: true,
              hosts: ['api.crm.example'],
              anySite: false,
            },
            { toolId: 'mcp', name: 'Docs MCP', connector: true, hosts: [], anySite: true },
          ],
        },
      ],
    });
  });

  it('treats an agent with no definition as having no tools', async () => {
    getDefinition.mockRejectedValue(refuse(Code.NotFound, 'nf'));
    await expect((await call('/v1/gate/outbound')).json()).resolves.toEqual({ agents: [] });
  });

  it('fails whole rather than claim a shorter list when a lookup fails', async () => {
    getDefinition.mockRejectedValue(refuse(Code.Unavailable, 'down'));
    expect((await call('/v1/gate/outbound')).status).toBe(503);
  });

  it('follows every page of agents', async () => {
    listAgents
      .mockResolvedValueOnce({ agents: [{ id: AGENT, handle: 'ada' }], nextPageToken: 'next' })
      .mockResolvedValueOnce(page([{ id: SILENT, handle: 'quiet' }]));
    getDefinition.mockResolvedValue(specOf('web_fetch'));
    const body = (await (await call('/v1/gate/outbound')).json()) as { agents: unknown[] };
    expect(body.agents).toHaveLength(2);
  });

  it('answers 503 without the registry clients', async () => {
    expect((await call('/v1/gate/outbound', 'GET', undefined, bare)).status).toBe(503);
  });
});
