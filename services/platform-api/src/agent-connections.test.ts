import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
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
const CONN = ulid();
const CONN_OLD = ulid();
const CONN_OTHER_HOST = ulid();
const CONN_UNBOUND = ulid();
const SERVER = ulid();
const SERVER_OLD = ulid();
const SERVER_OTHER = ulid();
const READ_TOOL = `mcp_${SERVER}_list`;
const WRITE_TOOL = `mcp_${SERVER}_send`;
const OLD_TOOL = `mcp_${SERVER_OLD}_list`;
const OTHER_TOOL = `mcp_${SERVER_OTHER}_list`;

const risks: Record<string, Record<string, string>> = {
  [READ_TOOL]: { call: 'read' },
  [WRITE_TOOL]: { call: 'write-reversible' },
  [OLD_TOOL]: { call: 'read' },
  [OTHER_TOOL]: { call: 'read' },
};
const owners = new Map([
  [AGENT_A, USER_A],
  [AGENT_B, USER_B],
]);
const conn = (id: string, host: string, mcpServerId: string) => ({
  ...{ id, host, mcpServerId, name: id, status: 'active' },
});
const connections = [
  conn(CONN, 'api.example.com', SERVER),
  conn(CONN_OLD, 'api.example.com', SERVER_OLD),
  conn(CONN_OTHER_HOST, 'other.example.com', SERVER_OTHER),
  conn(CONN_UNBOUND, 'unbound.example.com', ''),
];
const ref = (toolId: string) => ({ toolId, name: toolId, version: 1 });
const servers = [
  { id: SERVER, tools: [ref(READ_TOOL), ref(WRITE_TOOL)] },
  { id: SERVER_OLD, tools: [ref(OLD_TOOL)] },
  { id: SERVER_OTHER, tools: [ref(OTHER_TOOL)] },
];
let spec: unknown;

const getAgent = vi.fn((r: { userId: string; agentId: string }) =>
  owners.get(r.agentId) === r.userId
    ? Promise.resolve({ id: r.agentId })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const getTool = vi.fn((r: { toolId: string }) =>
  Promise.resolve({ status: 'approved', lintStatus: 'passed', riskClasses: risks[r.toolId] }),
);
const getDefinition = vi.fn(() =>
  Promise.resolve({ version: 3, specJson: new TextEncoder().encode(JSON.stringify(spec)) }),
);
const setAgentTools = vi.fn();
const listConnections = vi.fn(() => Promise.resolve({ connections }));
const listMcpServers = vi.fn(() => Promise.resolve({ servers }));

const agents = { getAgent } as unknown as Client<typeof Agents>;
const agentAdmin = { getDefinition, setAgentTools } as unknown as Client<typeof AgentAdmin>;
const toolAdmin = { getTool, listConnections, listMcpServers } as unknown as Client<
  typeof ToolAdmin
>;

let server: HttpServer;

function start(): Promise<HttpServer> {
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
      toolAdmin,
    }),
  });
}

async function put(connId: string, body: unknown, agentId = AGENT_A, as = 'a') {
  const res = await fetch(
    `http://127.0.0.1:${server.port}/v1/agents/${agentId}/connections/${connId}`,
    {
      method: 'PUT',
      headers: { authorization: `Bearer good-${as}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
  );
  return [res.status, (await res.json()) as Record<string, unknown>] as const;
}

const sent = (): { toolId: string; actions: string[] }[] =>
  (setAgentTools.mock.calls[0]?.[0] as { tools: { toolId: string; actions: string[] }[] }).tools;

beforeAll(async () => {
  server = await start();
});
afterAll(() => server.close());
beforeEach(() => {
  for (const m of [getAgent, getTool, getDefinition, setAgentTools]) m.mockClear();
  spec = { tools: [{ tool_id: 'files', version: 1, actions: ['read'] }] };
  setAgentTools.mockResolvedValue({ definition: { version: 4 }, changed: true });
});

describe('PUT /v1/agents/:id/connections/:connId', () => {
  it('grants only the read tools by default', async () => {
    const [status, body] = await put(CONN, {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ write: false, version: 4, replaced_connection_ids: [] });
    expect(sent().map((t) => t.toolId)).toEqual(['files', READ_TOOL]);
    expect(sent()[1]?.actions).toEqual(['call']);
  });

  it('also grants the write tools with write true', async () => {
    const [status, body] = await put(CONN, { write: true });
    expect(status).toBe(200);
    expect(body).toMatchObject({ write: true });
    expect(sent().map((t) => t.toolId)).toEqual(['files', READ_TOOL, WRITE_TOOL]);
  });

  it('replaces the tools of another connection to the same host and keeps other apps', async () => {
    spec = {
      tools: [
        { tool_id: OLD_TOOL, version: 1, actions: ['call'] },
        { tool_id: OTHER_TOOL, version: 1, actions: ['call'] },
      ],
    };
    const [status, body] = await put(CONN, {});
    expect(status).toBe(200);
    expect(body.replaced_connection_ids).toEqual([CONN_OLD]);
    expect(sent().map((t) => t.toolId)).toEqual([OTHER_TOOL, READ_TOOL]);
  });

  it('takes the write tools back when repeated without write', async () => {
    spec = { tools: [{ tool_id: WRITE_TOOL, version: 1, actions: ['call'] }] };
    await put(CONN, {});
    expect(sent().map((t) => t.toolId)).toEqual([READ_TOOL]);
  });

  it('answers 404 for another user agent, an unknown connection and 422 for an unbound one', async () => {
    expect((await put(CONN, {}, AGENT_B))[0]).toBe(404);
    expect((await put(ulid(), {}))[0]).toBe(404);
    const [status, body] = await put(CONN_UNBOUND, {});
    expect([status, body.code]).toEqual([422, 'connection_unbound']);
    expect(setAgentTools).not.toHaveBeenCalled();
  });

  it('answers 400 for a bad id, a missing or invalid body', async () => {
    expect((await put('nope', {}))[0]).toBe(400);
    expect((await put(CONN, ''))[0]).toBe(400);
    expect((await put(CONN, { write: 'yes' }))[0]).toBe(400);
    expect((await put(CONN, { write: true, extra: 1 }))[0]).toBe(400);
  });

  it('reads the connection and server lists together', async () => {
    let serversAsked = (): void => undefined;
    const asked = new Promise<void>((r) => (serversAsked = r));
    listMcpServers.mockImplementationOnce(() => {
      serversAsked();
      return Promise.resolve({ servers });
    });
    // The connection list answers only once the server list was asked for: a serial read hangs.
    listConnections.mockImplementationOnce(() => asked.then(() => ({ connections })));
    expect((await put(CONN, {}))[0]).toBe(200);
  });

  it('answers the connection list failure when both lists fail, and 404 over a server failure', async () => {
    listConnections.mockRejectedValueOnce(new ConnectError('down', Code.Unavailable));
    listMcpServers.mockRejectedValueOnce(new ConnectError('bad', Code.InvalidArgument));
    const [status, body] = await put(CONN, {});
    expect([status, body.code]).toEqual([503, 'registry_unavailable']);
    listMcpServers.mockRejectedValueOnce(new ConnectError('bad', Code.InvalidArgument));
    expect((await put(ulid(), {}))[0]).toBe(404);
    listMcpServers.mockRejectedValueOnce(new ConnectError('bad', Code.InvalidArgument));
    expect((await put(CONN, {}))[0]).toBe(400);
  });

  const overLimit = (n: number): string =>
    `an agent can hold at most 120 tool actions; this change would give it ${n}`;

  it.each([
    [119, [], 200, undefined],
    [120, [], 400, overLimit(121)],
    [130, [], 400, overLimit(131)],
    [130, [WRITE_TOOL], 200, undefined],
    [130, [READ_TOOL, WRITE_TOOL], 200, undefined],
  ])(
    'holding %i actions and %j, answers a read grant with %i',
    async (held, app, want, message) => {
      const actions = Array.from({ length: held }, (_, i) => `a${i}`);
      const granted = app.map((tool_id) => ({ tool_id, version: 1, actions: ['call'] }));
      spec = { tools: [{ tool_id: 'files', version: 1, actions }, ...granted] };
      const [status, body] = await put(CONN, {});
      expect([status, body.message]).toEqual([want, message]);
      expect(setAgentTools).toHaveBeenCalledTimes(want === 200 ? 1 : 0);
    },
  );

  it('answers 409 when the definition changed under it', async () => {
    setAgentTools.mockRejectedValue(new ConnectError('stale', Code.Aborted));
    expect((await put(CONN, {}))[0]).toBe(409);
  });
});
