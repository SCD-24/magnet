import type { Client } from '@connectrpc/connect';
import { Code } from '@connectrpc/connect';
import { DefaultAgentArchivedBody, DefaultAgentNotFoundBody } from '@magnet/api-contract';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT, USER_A, UNAVAILABLE, reject, result } from './agent-model-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const setDefaultAgent = vi.fn();
const agentAdmin = { setDefaultAgent } as unknown as Client<typeof AgentAdmin>;
const agents = {} as unknown as Client<typeof Agents>;
const models = {} as unknown as Client<typeof ModelGateway>;

/** Starts a platform-api test server with the given AgentAdmin client (or none). */
function start(admin: Client<typeof AgentAdmin> | undefined): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }, USER_A),
      agents,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      agentAdmin: admin,
      models,
    }),
  });
}

let server: HttpServer;
let base = '';

beforeAll(async () => {
  server = await start(agentAdmin);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => setDefaultAgent.mockReset());

/** PUTs a raw body to the default-agent endpoint. */
const put = (raw: string, origin = base): Promise<Response> =>
  fetch(`${origin}/v1/me/default-agent`, {
    method: 'PUT',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    body: raw,
  });
/** PUTs a JSON body to the default-agent endpoint. */
const putJson = (b: unknown): Promise<Response> => put(JSON.stringify(b));

describe('PUT /v1/me/default-agent success', () => {
  it('sets the default for the caller and answers 200 with defaultAgentId', async () => {
    setDefaultAgent.mockResolvedValue({});
    expect(await result(await putJson({ agentId: AGENT }))).toEqual([
      200,
      { defaultAgentId: AGENT },
    ]);
    expect(setDefaultAgent).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT });
  });

  it('takes userId from the caller, so a body userId is rejected and never sent', async () => {
    const res = await putJson({ agentId: AGENT, userId: 'someone-else' });
    expect(res.status).toBe(400);
    expect(setDefaultAgent).not.toHaveBeenCalled();
  });

  it('rejects an oversized body with 413 payload_too_large', async () => {
    const res = await putJson({ agentId: AGENT, pad: 'x'.repeat(5000) });
    expect(await result(res)).toEqual([
      413,
      { code: 'payload_too_large', message: 'request body too large' },
    ]);
    expect(setDefaultAgent).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/me/default-agent validation', () => {
  it('rejects a body that is not JSON, lacks agentId, or has a non-ULID agentId', async () => {
    const bodies = ['not json', '{}', JSON.stringify({ agentId: 'nope' })];
    for (const raw of bodies) {
      expect(await result(await put(raw))).toEqual([
        400,
        { code: 'invalid_body', message: 'body must be {agentId}' },
      ]);
    }
    expect(setDefaultAgent).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/me/default-agent registry errors', () => {
  it('answers 404 not_found for an unknown or foreign agent', async () => {
    setDefaultAgent.mockImplementationOnce(() => reject(Code.NotFound, 'agent not found'));
    const [status, body] = await result(await putJson({ agentId: AGENT }));
    expect(status).toBe(404);
    expect(body).toEqual({ code: 'not_found', message: 'agent not found' });
    expect(DefaultAgentNotFoundBody.safeParse(body).success).toBe(true);
  });

  it('answers 409 agent_archived for an archived agent', async () => {
    setDefaultAgent.mockImplementationOnce(() => reject(Code.FailedPrecondition, 'not_active'));
    const [status, body] = await result(await putJson({ agentId: AGENT }));
    expect(status).toBe(409);
    expect(body).toEqual({ code: 'agent_archived', message: 'the agent is archived' });
    expect(DefaultAgentArchivedBody.safeParse(body).success).toBe(true);
  });

  it('answers 503 with Retry-After when the registry is down', async () => {
    setDefaultAgent.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    const res = await putJson({ agentId: AGENT });
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await result(res)).toEqual([503, UNAVAILABLE]);
  });
});

describe('PUT /v1/me/default-agent access', () => {
  it('answers 503 agent_admin_unavailable without an AgentAdmin client', async () => {
    const s = await start(undefined);
    try {
      const res = await put(JSON.stringify({ agentId: AGENT }), `http://127.0.0.1:${s.port}`);
      expect(await result(res)).toEqual([
        503,
        { code: 'agent_admin_unavailable', message: 'agent admin unavailable' },
      ]);
    } finally {
      await s.close();
    }
  });
});
