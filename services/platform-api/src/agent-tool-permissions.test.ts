import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { ToolPermissionLevel } from '@magnet/guard-proto';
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
const TOOL = ulid();
// Shape of tool-mcp-registry's mcpToolId: mcp_<server ULID>_<sanitized name>.
const MCP_TOOL = `mcp_${ulid()}_send-mail_v2`;

const getToolPermissions = vi.fn();
const setToolPermissions = vi.fn();
const agentAdmin = { getToolPermissions, setToolPermissions } as unknown as Client<
  typeof AgentAdmin
>;

function start(withAdmin: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: {} as Client<typeof Agents>,
      agentAdmin: withAdmin ? agentAdmin : undefined,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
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

const path = (agent = AGENT_A, tool = TOOL): string =>
  `/v1/agents/${agent}/tools/${tool}/permissions`;
const wire = {
  toolId: TOOL,
  actions: [
    { action: 'read', level: ToolPermissionLevel.ALLOW, riskClass: 'low' },
    { action: 'send', level: ToolPermissionLevel.ASK, riskClass: '' },
    { action: 'wipe', level: ToolPermissionLevel.DENY, riskClass: 'high' },
  ],
};
const json = {
  toolId: TOOL,
  actions: [
    { action: 'read', level: 'allow', riskClass: 'low' },
    { action: 'send', level: 'ask', riskClass: 'unknown' },
    { action: 'wipe', level: 'deny', riskClass: 'high' },
  ],
};

beforeAll(async () => {
  server = await start(true);
  off = await start(false);
});
afterAll(async () => {
  await server.close();
  await off.close();
});
beforeEach(() => {
  getToolPermissions.mockReset().mockResolvedValue(wire);
  setToolPermissions.mockReset().mockResolvedValue(wire);
});

describe('GET /v1/agents/:id/tools/:toolId/permissions', () => {
  it('returns each action with its level as a string, for the authenticated caller', async () => {
    const [status, body] = await call('GET', path(), undefined, { as: 'b' });
    expect(status).toBe(200);
    expect(body).toEqual(json);
    expect(getToolPermissions).toHaveBeenCalledWith({
      userId: USER_B,
      agentId: AGENT_A,
      toolId: TOOL,
    });
  });

  it('answers 404 when the registry says NotFound (another user agent)', async () => {
    getToolPermissions.mockRejectedValue(new ConnectError('agent not found', Code.NotFound));
    const [status, body] = await call('GET', path(), undefined, { as: 'b' });
    expect(status).toBe(404);
    expect(body).toMatchObject({ code: 'not_found' });
  });

  it.each([
    ['an MCP tool', MCP_TOOL],
    ['a built-in tool', 'web_search'],
  ])('passes %s id to the registry', async (_name, toolId) => {
    expect((await call('GET', path(AGENT_A, toolId)))[0]).toBe(200);
    expect(getToolPermissions).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT_A, toolId });
  });

  it.each([
    ['agent id', path('nope')],
    ['tool id', path(AGENT_A, 'nope')],
    ['MCP id with a bad server id', path(AGENT_A, 'mcp_nope_send')],
    ['tool id with a colon', path(AGENT_A, `${TOOL}:x`)],
  ])('answers 400 for a malformed %s without calling the registry', async (_name, p) => {
    const [status] = await call('GET', p);
    expect(status).toBe(400);
    expect(getToolPermissions).not.toHaveBeenCalled();
  });

  it('answers 400 when the registry says InvalidArgument', async () => {
    getToolPermissions.mockRejectedValue(new ConnectError('bad', Code.InvalidArgument));
    expect((await call('GET', path()))[0]).toBe(400);
  });

  it('answers 503 when the registry client is absent', async () => {
    const [status] = await call('GET', path(), undefined, { s: off });
    expect(status).toBe(503);
  });
});

describe('PUT /v1/agents/:id/tools/:toolId/permissions', () => {
  const body = {
    actions: [
      { action: 'read', level: 'deny' },
      { action: 'send', level: 'allow' },
      { action: 'wipe', level: 'ask' },
    ],
  };

  it('maps levels to the enum and the reply back to strings', async () => {
    const [status, res] = await call('PUT', path(), body);
    expect(status).toBe(200);
    expect(res).toEqual(json);
    expect(setToolPermissions).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT_A,
      toolId: TOOL,
      actions: [
        { action: 'read', level: ToolPermissionLevel.DENY },
        { action: 'send', level: ToolPermissionLevel.ALLOW },
        { action: 'wipe', level: ToolPermissionLevel.ASK },
      ],
    });
  });

  it('toggles files delete through the handler', async () => {
    const reply = {
      toolId: 'files',
      actions: [{ action: 'delete', level: ToolPermissionLevel.ALLOW, riskClass: 'write' }],
    };
    setToolPermissions.mockResolvedValue(reply);
    const put = { actions: [{ action: 'delete', level: 'allow' }] };
    const [status, res] = await call('PUT', path(AGENT_A, 'files'), put);
    expect(status).toBe(200);
    expect(res).toEqual({
      toolId: 'files',
      actions: [{ action: 'delete', level: 'allow', riskClass: 'write' }],
    });
    expect(setToolPermissions).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT_A,
      toolId: 'files',
      actions: [{ action: 'delete', level: ToolPermissionLevel.ALLOW }],
    });
  });

  it('changes the levels of an MCP tool', async () => {
    const [status] = await call('PUT', path(AGENT_A, MCP_TOOL), body);
    expect(status).toBe(200);
    expect(setToolPermissions.mock.calls[0]?.[0]).toMatchObject({ toolId: MCP_TOOL });
  });

  it('passes the authenticated caller as user_id', async () => {
    await call('PUT', path(), body, { as: 'b' });
    expect(setToolPermissions.mock.calls[0]?.[0]).toMatchObject({ userId: USER_B });
  });

  it.each([
    ['empty actions', { actions: [] }],
    ['unknown level', { actions: [{ action: 'read', level: 'maybe' }] }],
    [
      'too many actions',
      {
        actions: Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, (_, i) => ({
          action: `a${i}`,
          level: 'ask',
        })),
      },
    ],
    ['extra key', { actions: [{ action: 'read', level: 'ask' }], extra: 1 }],
    ['malformed json', '{nope'],
  ])('answers 400 for an invalid body: %s', async (_name, bad) => {
    const [status, res] = await call('PUT', path(), bad);
    expect(status).toBe(400);
    expect(res).toMatchObject({ code: 'invalid_body' });
    expect(setToolPermissions).not.toHaveBeenCalled();
  });

  it('answers 404 for NotFound', async () => {
    setToolPermissions.mockRejectedValue(new ConnectError('tool not on allowlist', Code.NotFound));
    expect((await call('PUT', path(), body))[0]).toBe(404);
  });

  it('answers 400 for InvalidArgument', async () => {
    setToolPermissions.mockRejectedValue(new ConnectError('action', Code.InvalidArgument));
    expect((await call('PUT', path(), body))[0]).toBe(400);
  });

  it('answers 409 for FailedPrecondition with the registry message', async () => {
    const msg = 'built-in tool levels cannot be changed except files delete and routines delete';
    setToolPermissions.mockRejectedValue(new ConnectError(msg, Code.FailedPrecondition));
    const [status, res] = await call('PUT', path(), body);
    expect(status).toBe(409);
    expect(JSON.stringify(res)).toContain(msg);
  });

  it('answers 503 when the registry is unavailable', async () => {
    setToolPermissions.mockRejectedValue(new ConnectError('down', Code.Unavailable));
    expect((await call('PUT', path(), body))[0]).toBe(503);
  });

  it('answers 503 when the registry client is absent', async () => {
    expect((await call('PUT', path(), body, { s: off }))[0]).toBe(503);
  });
});
