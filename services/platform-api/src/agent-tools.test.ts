import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const AGENT_A = ulid();
const AGENT_B = ulid();
const TOOL = ulid();
const PRIVATE_TOOL = ulid();
const TOO_MANY_ACTIONS = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, (_, i) => `a${i}`);

interface FakeTool {
  owner: string | null;
  kind: string;
  status: string;
  lintStatus: string;
  name: string;
  description: string;
  riskClasses: Record<string, string>;
}

/** Tools by `${id}@${version}`; a null owner is the shared catalogue. */
const tools = new Map<string, FakeTool>();
const specs = new Map<string, unknown>();
const owners = new Map<string, string>([
  [AGENT_A, USER_A],
  [AGENT_B, USER_B],
]);

const getAgent = vi.fn((r: { userId: string; agentId: string }) =>
  owners.get(r.agentId) === r.userId
    ? Promise.resolve({ id: r.agentId, handle: 'ada', status: 'active', definitionVersion: '3' })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const getTool = vi.fn((r: { userId: string; toolId: string; version: number }) => {
  const t = tools.get(`${r.toolId}@${r.version}`);
  if (t === undefined || (t.owner !== null && t.owner !== r.userId)) {
    return Promise.reject(new ConnectError('unknown tool version', Code.NotFound));
  }
  return Promise.resolve({ ...t, toolId: r.toolId, version: r.version });
});
const getDefinition = vi.fn((r: { agentId: string }) =>
  Promise.resolve({
    version: 3,
    specJson: new TextEncoder().encode(JSON.stringify(specs.get(r.agentId) ?? {})),
  }),
);
const setAgentTools = vi.fn();

const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;
const agentAdmin = { getDefinition, setAgentTools } as unknown as Client<typeof AgentAdmin>;
const listMcpServers = vi.fn();
const listConnections = vi.fn();
const toolAdmin = { getTool, listMcpServers, listConnections } as unknown as Client<
  typeof ToolAdmin
>;

function start(withTools: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents,
      agentAdmin,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      toolAdmin: withTools ? toolAdmin : undefined,
    }),
  });
}

let server: HttpServer;
let off: HttpServer;

async function call(
  method: string,
  path: string,
  body?: unknown,
  opts: { as?: string; s?: HttpServer } = {},
): Promise<[number, Record<string, unknown>]> {
  const s = opts.s ?? server;
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: `Bearer good-${opts.as ?? 'a'}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)];
}

const path = (id = AGENT_A): string => `/v1/agents/${id}/tools`;
const grant = (toolId = TOOL, version = 2, actions = ['read']) => ({
  tool_id: toolId,
  version,
  actions,
});
const put = (tl: unknown[], extra: Record<string, unknown> = {}) => ({
  tools: tl,
  expected_version: 3,
  ...extra,
});

function tool(over: Partial<FakeTool> = {}): FakeTool {
  return {
    owner: null,
    kind: 'http',
    status: 'approved',
    lintStatus: 'passed',
    name: 'Mailer',
    description: 'Send email',
    riskClasses: { read: 'low', send: 'high' },
    ...over,
  };
}

/** Grants of `n` actions in all, at most 30 to a tool, each tool registered. */
function grantsOf(n: number) {
  return Array.from({ length: Math.ceil(n / 30) }, (_, i) => {
    const actions = Array.from({ length: Math.min(30, n - i * 30) }, (_, j) => `a${j}`);
    const riskClasses = Object.fromEntries(actions.map((a) => [a, 'low']));
    tools.set(`T${i}@1`, tool({ riskClasses }));
    return grant(`T${i}`, 1, actions);
  });
}

beforeAll(async () => {
  server = await start(true);
  off = await start(false);
});
afterAll(async () => {
  await server.close();
  await off.close();
});
beforeEach(() => {
  for (const m of [getAgent, getTool, getDefinition, setAgentTools]) m.mockClear();
  listMcpServers.mockReset().mockResolvedValue({ servers: [] });
  listConnections.mockReset().mockResolvedValue({ connections: [] });
  tools.clear();
  specs.clear();
  tools.set(`${TOOL}@2`, tool());
  tools.set(`${PRIVATE_TOOL}@1`, tool({ owner: USER_A, name: 'Mine' }));
  setAgentTools.mockResolvedValue({
    agent: { id: AGENT_A, handle: 'ada', status: 'active', activeDefinitionVersion: 4 },
    definition: { version: 4 },
    changed: true,
  });
});

describe('GET /v1/agents/{id}/tools', () => {
  it('lists the grants with tool name and description', async () => {
    specs.set(AGENT_A, { tools: [grant(TOOL, 2, ['read', 'send'])] });
    const [status, body] = await call('GET', path());
    expect(status).toBe(200);
    expect(body).toEqual({
      version: 3,
      tools: [
        {
          tool_id: TOOL,
          version: 2,
          actions: ['read', 'send'],
          name: 'Mailer',
          description: 'Send email',
        },
      ],
    });
    expect(getDefinition).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT_A, version: 0 });
  });

  it('returns an empty list for an agent without tools', async () => {
    expect((await call('GET', path()))[1]).toEqual({ version: 3, tools: [] });
  });

  it('lists missing and revoked tools as unavailable', async () => {
    tools.set(`${TOOL}@1`, tool({ status: 'revoked' }));
    specs.set(AGENT_A, { tools: [grant(TOOL, 1), grant(ulid(), 1, ['run'])] });
    const [, body] = await call('GET', path());
    const list = body.tools as Record<string, unknown>[];
    expect(list).toHaveLength(2);
    for (const e of list) {
      expect(e).toMatchObject({ name: '', description: '', available: false });
    }
  });

  it("answers 404 for another user's agent", async () => {
    const [status, body] = await call('GET', path(AGENT_B));
    expect([status, body.code]).toEqual([404, 'not_found']);
    expect(getDefinition).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad id', async () => {
    expect((await call('GET', '/v1/agents/nope/tools'))[0]).toBe(400);
  });

  it('answers 503 tool_admin_unavailable without a tool registry', async () => {
    const [status, body] = await call('GET', path(), undefined, { s: off });
    expect([status, body.code]).toEqual([503, 'tool_admin_unavailable']);
  });

  it('answers 503 when the tool registry is down', async () => {
    specs.set(AGENT_A, { tools: [grant()] });
    getTool.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await call('GET', path()))[0]).toBe(503);
  });

  it('requires a bearer token', async () => {
    const res = await fetch(`http://127.0.0.1:${server.port}${path()}`);
    expect(res.status).toBe(401);
  });
});

describe('PUT /v1/agents/{id}/tools', () => {
  it('saves the allowlist through SetAgentTools', async () => {
    const [status, body] = await call('PUT', path(), put([grant()], { acknowledge: true }));
    expect(status).toBe(200);
    expect(body).toEqual({
      agent: { id: AGENT_A, handle: 'ada', status: 'active', version: 4 },
      changed: true,
      version: 4,
    });
    expect(setAgentTools).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT_A,
      tools: [{ toolId: TOOL, version: 2, actions: ['read'] }],
      expectedVersion: 3,
      acknowledge: true,
    });
  });

  it('removes every tool with an empty list and reports an unchanged save', async () => {
    setAgentTools.mockResolvedValue({
      agent: { id: AGENT_A, handle: 'ada', status: 'active', activeDefinitionVersion: 3 },
      definition: { version: 3 },
      changed: false,
    });
    const [status, body] = await call('PUT', path(), put([]));
    expect([status, body.changed, body.version]).toEqual([200, false, 3]);
    expect(setAgentTools.mock.calls[0]?.[0]).toMatchObject({ tools: [], acknowledge: false });
    expect(getTool).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown tool', () => grant(ulid(), 1), 'unknown_tool'],
    ['unknown version', () => grant(TOOL, 9), 'unknown_tool'],
    ['unknown action', () => grant(TOOL, 2, ['delete']), 'unknown_action'],
  ])('answers 422 for %s and writes nothing', async (_n, g, code) => {
    const [status, body] = await call('PUT', path(), put([g()]));
    expect([status, body.code]).toEqual([422, code]);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it.each([
    ['pending approval', { status: 'pending_approval' }, 'tool_not_approved'],
    ['revoked', { status: 'revoked' }, 'tool_not_approved'],
    ['lint failed', { lintStatus: 'failed' }, 'tool_not_approved'],
    ['lint pending', { lintStatus: 'pending' }, 'tool_not_approved'],
    ['a code tool', { kind: 'code' }, 'tool_kind_unsupported'],
  ])('answers 422 for %s', async (_n, over, code) => {
    tools.set(`${TOOL}@2`, tool(over));
    const [status, body] = await call('PUT', path(), put([grant()]));
    expect([status, body.code]).toEqual([422, code]);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it.each([
    [120, 200, undefined],
    [121, 400, 'an agent can hold at most 120 tool actions; this change would give it 121'],
  ])('answers a save of %i tool actions with %i', async (n, want, message) => {
    const [status, body] = await call('PUT', path(), put(grantsOf(n)));
    expect([status, body.message]).toEqual([want, message]);
    expect(setAgentTools).toHaveBeenCalledTimes(want === 200 ? 1 : 0);
  });

  it('grants an mcp tool and passes its actions to the registry unchanged', async () => {
    const riskClasses = { read: 'read', write: 'write-irreversible' };
    tools.set(`${TOOL}@2`, tool({ kind: 'mcp', riskClasses }));
    const [status] = await call('PUT', path(), put([grant(TOOL, 2, ['read', 'write'])]));
    expect(status).toBe(200);
    expect(setAgentTools.mock.calls[0]?.[0]).toMatchObject({
      tools: [{ toolId: TOOL, version: 2, actions: ['read', 'write'] }],
    });
    setAgentTools.mockClear();
    const [refused, body] = await call('PUT', path(), put([grant(TOOL, 2, ['delete'])]));
    expect([refused, body.code]).toEqual([422, 'unknown_action']);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  describe('write actions on a listed connection', () => {
    const CONN = ulid();
    const listed = (listedId = 'gmail') => ({
      servers: [{ listedId, credentialHandle: `conn.${CONN}`, tools: [{ toolId: TOOL }] }],
    });
    beforeEach(() => {
      const riskClasses = { read: 'read', write: 'write-irreversible' };
      tools.set(`${TOOL}@2`, tool({ kind: 'mcp', riskClasses }));
      listMcpServers.mockResolvedValue(listed());
    });

    it('answers 422 connection_write_not_enabled while write is off', async () => {
      listConnections.mockResolvedValue({ connections: [{ id: CONN, writeEnabled: false }] });
      const [status, body] = await call('PUT', path(), put([grant(TOOL, 2, ['read', 'write'])]));
      expect([status, body.code]).toEqual([422, 'connection_write_not_enabled']);
      expect(listConnections).toHaveBeenCalledWith({ userId: USER_A });
      expect(setAgentTools).not.toHaveBeenCalled();
    });

    it('grants once write is enabled', async () => {
      listConnections.mockResolvedValue({ connections: [{ id: CONN, writeEnabled: true }] });
      expect((await call('PUT', path(), put([grant(TOOL, 2, ['read', 'write'])])))[0]).toBe(200);
    });

    it('leaves read actions unchanged', async () => {
      expect((await call('PUT', path(), put([grant(TOOL, 2, ['read'])])))[0]).toBe(200);
      expect(listMcpServers).not.toHaveBeenCalled();
    });

    it('leaves custom servers unchanged', async () => {
      listMcpServers.mockResolvedValue(listed(''));
      expect((await call('PUT', path(), put([grant(TOOL, 2, ['read', 'write'])])))[0]).toBe(200);
    });

    it('fails closed with 503 when the lookup fails', async () => {
      listMcpServers.mockRejectedValue(new ConnectError('down', Code.Unavailable));
      expect((await call('PUT', path(), put([grant(TOOL, 2, ['read', 'write'])])))[0]).toBe(503);
      expect(setAgentTools).not.toHaveBeenCalled();
    });
  });

  it('lets only the owner grant a private tool', async () => {
    expect((await call('PUT', path(), put([grant(PRIVATE_TOOL, 1)])))[0]).toBe(200);
    setAgentTools.mockClear();
    const [status, body] = await call('PUT', path(AGENT_B), put([grant(PRIVATE_TOOL, 1)]), {
      as: 'b',
    });
    expect([status, body.code]).toEqual([422, 'unknown_tool']);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it("answers 404 for another user's agent before checking tools", async () => {
    const [status, body] = await call('PUT', path(AGENT_B), put([grant()]));
    expect([status, body.code]).toEqual([404, 'not_found']);
    expect(getTool).not.toHaveBeenCalled();
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed json', '{'],
    ['missing expected_version', { tools: [] }],
    ['zero expected_version', put([], { expected_version: 0 })],
    ['unknown key', put([], { extra: 1 })],
    ['empty actions', put([grant(TOOL, 2, [])])],
    ['version 0', put([grant(TOOL, 0)])],
    ['duplicate tool_id', put([grant(), grant()])],
    ['too many tools', put(Array.from({ length: 21 }, () => grant(ulid())))],
    ['too many actions', put([grant(TOOL, 2, TOO_MANY_ACTIONS)])],
  ])('answers 400 invalid_body for %s', async (_n, body) => {
    const [status, res] = await call('PUT', path(), body);
    expect([status, res.code]).toEqual([400, 'invalid_body']);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad agent id', async () => {
    expect((await call('PUT', '/v1/agents/nope/tools', put([])))[0]).toBe(400);
  });

  it('answers 409 version_conflict with the current agent', async () => {
    setAgentTools.mockRejectedValue(new ConnectError('stale', Code.Aborted));
    const [status, body] = await call('PUT', path(), put([grant()]));
    expect([status, body.code]).toEqual([409, 'version_conflict']);
    expect(body.agent).toMatchObject({ id: AGENT_A });
  });

  it('answers 404 when the registry no longer finds the agent', async () => {
    setAgentTools.mockRejectedValue(new ConnectError('nf', Code.NotFound));
    expect((await call('PUT', path(), put([grant()])))[0]).toBe(404);
  });

  it('answers 503 tool_admin_unavailable without a tool registry', async () => {
    const [status, body] = await call('PUT', path(), put([]), { s: off });
    expect([status, body.code]).toEqual([503, 'tool_admin_unavailable']);
  });

  it('answers 503 when the tool registry is down', async () => {
    getTool.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    expect((await call('PUT', path(), put([grant()])))[0]).toBe(503);
    expect(setAgentTools).not.toHaveBeenCalled();
  });
});
