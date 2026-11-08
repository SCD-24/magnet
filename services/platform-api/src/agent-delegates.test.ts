import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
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
const TARGET = ulid();
const GONE = ulid();
const owners = new Map<string, string>([
  [AGENT_A, USER_A],
  [AGENT_B, USER_B],
  [TARGET, USER_A],
]);
let spec: unknown = {};

const getAgent = vi.fn((r: { userId: string; agentId: string }) =>
  owners.get(r.agentId) === r.userId
    ? Promise.resolve({ id: r.agentId, handle: `@h-${r.agentId.slice(-4)}`, status: 'active' })
    : Promise.reject(new ConnectError('nf', Code.NotFound)),
);
const getDefinition = vi.fn(() =>
  Promise.resolve({ version: 3, specJson: new TextEncoder().encode(JSON.stringify(spec)) }),
);
const setDelegationTargets = vi.fn();
const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;
const agentAdmin = { getDefinition, setDelegationTargets } as unknown as Client<typeof AgentAdmin>;

function start(withAdmin: boolean): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents,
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
  s: HttpServer = server,
): Promise<[number, Record<string, unknown>]> {
  const res = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return [res.status, text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)];
}

const path = (id = AGENT_A): string => `/v1/agents/${id}/delegates`;
const put = (ids: string[], extra: Record<string, unknown> = {}) => ({
  expected_version: 3,
  can_delegate_to: ids,
  ...extra,
});

beforeAll(async () => {
  server = await start(true);
  off = await start(false);
});
afterAll(async () => {
  await server.close();
  await off.close();
});
beforeEach(() => {
  for (const m of [getAgent, getDefinition, setDelegationTargets]) m.mockClear();
  spec = {};
  setDelegationTargets.mockResolvedValue({
    agent: { id: AGENT_A, handle: 'ada', status: 'active', activeDefinitionVersion: 4 },
    definition: { version: 4 },
    changed: true,
  });
});

describe('GET /v1/agents/{id}/delegates', () => {
  it('lists the targets with handles', async () => {
    spec = { collaboration: { can_delegate_to: [TARGET] } };
    const [status, body] = await call('GET', path());
    expect(status).toBe(200);
    expect(body).toEqual({
      agent_id: AGENT_A,
      version: 3,
      can_delegate_to: [{ agent_id: TARGET, handle: `@h-${TARGET.slice(-4)}` }],
    });
  });

  it('answers an empty list when the definition has no collaboration', async () => {
    const [status, body] = await call('GET', path());
    expect(status).toBe(200);
    expect(body['can_delegate_to']).toEqual([]);
  });

  it('answers 404 for another user, 400 for a bad id, 503 without admin', async () => {
    expect((await call('GET', path(AGENT_B)))[0]).toBe(404);
    expect((await call('GET', '/v1/agents/nope/delegates'))[0]).toBe(400);
    expect((await call('GET', path(), undefined, off))[0]).toBe(503);
  });
});

describe('PUT /v1/agents/{id}/delegates', () => {
  it('saves through the registry with the caller user id', async () => {
    const [status, body] = await call('PUT', path(), put([TARGET]));
    expect(status).toBe(200);
    expect(setDelegationTargets).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT_A,
      expectedVersion: 3,
      canDelegateTo: [TARGET],
    });
    expect(body).toEqual({
      agent_id: AGENT_A,
      version: 4,
      can_delegate_to: [{ agent_id: TARGET, handle: `@h-${TARGET.slice(-4)}` }],
    });
  });

  it('answers 400 for a bad body and never calls the registry', async () => {
    for (const b of [put([TARGET, TARGET]), put(['x']), put([], { extra: 1 }), '{']) {
      expect((await call('PUT', path(), b))[0]).toBe(400);
    }
    expect(setDelegationTargets).not.toHaveBeenCalled();
  });

  it('answers 413 payload_too_large for an oversized body', async () => {
    const [status, res] = await call('PUT', path(), put([], { pad: 'x'.repeat(8192) }));
    expect([status, res.code]).toEqual([413, 'payload_too_large']);
    expect(setDelegationTargets).not.toHaveBeenCalled();
  });

  it('maps registry errors', async () => {
    setDelegationTargets.mockRejectedValueOnce(
      new ConnectError('bad target', Code.InvalidArgument),
    );
    expect((await call('PUT', path(), put([GONE])))[0]).toBe(400);
    setDelegationTargets.mockRejectedValueOnce(new ConnectError('version_conflict', Code.Aborted));
    const [status, body] = await call('PUT', path(), put([TARGET]));
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'version_conflict' });
    setDelegationTargets.mockRejectedValueOnce(new ConnectError('nf', Code.NotFound));
    expect((await call('PUT', path(), put([TARGET])))[0]).toBe(404);
  });
});
