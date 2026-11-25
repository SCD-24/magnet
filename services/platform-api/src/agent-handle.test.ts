import { Code } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT,
  UNAVAILABLE,
  USER_A,
  agentJson,
  getAgent,
  registryAgent,
  reject,
  result,
} from './agent-model-harness.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const renameHandle = vi.fn();
const agentAdmin = { renameHandle } as unknown as Client<typeof AgentAdmin>;
const agents = { getAgent } as unknown as Client<typeof Agents>;
let server: HttpServer;
let bare: HttpServer;
let base: string;

const serve = (admin: typeof agentAdmin | undefined): Promise<HttpServer> =>
  startHttpServer({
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
    }),
  });

const put = (raw: string, id = AGENT, auth = 'Bearer good-a', origin = base): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}/handle`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: raw,
  });
const putJson = (b: unknown, id = AGENT): Promise<Response> => put(JSON.stringify(b), id);

beforeAll(async () => {
  server = await serve(agentAdmin);
  bare = await serve(undefined);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
  await bare.close();
});
beforeEach(() => {
  renameHandle.mockReset();
  getAgent.mockReset();
  getAgent.mockResolvedValue(registryAgent);
});

describe('PUT /v1/agents/:id/handle', () => {
  it('renames and returns the agent as GET does', async () => {
    renameHandle.mockResolvedValue({});
    const res = await putJson({ handle: 'New-Bot' });
    expect(await result(res)).toEqual([200, agentJson]);
    expect(renameHandle).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      newHandle: '@new-bot',
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT });
  });

  it('rejects invalid bodies, a broadcast word and a bad id without calling the registry', async () => {
    const bads = [
      JSON.stringify({ handle: 'a b' }),
      JSON.stringify({ handle: 'ab' }),
      JSON.stringify({ handle: '@here' }),
      JSON.stringify({ handle: 'new-bot', title: 't' }),
      JSON.stringify({}),
      'not json',
    ];
    for (const b of bads) {
      const [status, json] = await result(await put(b));
      expect(status).toBe(400);
      expect(json).toEqual({ code: 'invalid_body', message: expect.any(String) });
    }
    expect(await result(await putJson({ handle: 'new-bot' }, 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
    expect(renameHandle).not.toHaveBeenCalled();
  });

  it('answers 409 handle_taken when the handle is taken or reserved by the registry', async () => {
    for (const msg of ['handle is already taken', 'handle is reserved']) {
      renameHandle.mockImplementationOnce(() => reject(Code.AlreadyExists, msg));
      expect(await result(await putJson({ handle: 'new-bot' }))).toEqual([
        409,
        { code: 'handle_taken', message: msg },
      ]);
    }
  });

  it('answers 409 not_active for an archived agent', async () => {
    renameHandle.mockImplementationOnce(() => reject(Code.FailedPrecondition, 'not_active'));
    expect(await result(await putJson({ handle: 'new-bot' }))).toEqual([
      409,
      { code: 'not_active', message: 'not_active' },
    ]);
  });

  it('answers 404 for an agent the caller does not own', async () => {
    renameHandle.mockImplementationOnce(() => reject(Code.NotFound, 'agent not found'));
    expect(await result(await putJson({ handle: 'new-bot' }))).toEqual([
      404,
      { code: 'not_found', message: 'agent not found' },
    ]);
  });

  it('answers 503 with Retry-After when the registry is down', async () => {
    renameHandle.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    const res = await putJson({ handle: 'new-bot' });
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await result(res)).toEqual([503, UNAVAILABLE]);
  });

  it('answers 502 agent_read_failed when the read-back fails after a committed rename', async () => {
    renameHandle.mockResolvedValueOnce({});
    getAgent.mockImplementationOnce(() => reject(Code.Internal));
    expect(await result(await putJson({ handle: 'new-bot' }))).toEqual([
      502,
      {
        code: 'agent_read_failed',
        message: 'handle saved; re-read the agent with GET /v1/agents/:id',
      },
    ]);
  });

  it('answers 503 without the admin client', async () => {
    const res = await put(
      JSON.stringify({ handle: 'new-bot' }),
      AGENT,
      'Bearer good-a',
      `http://127.0.0.1:${bare.port}`,
    );
    expect(await result(res)).toEqual([
      503,
      { code: 'agent_admin_unavailable', message: 'agent admin unavailable' },
    ]);
  });

  it('answers 401 when unauthenticated', async () => {
    const res = await put(JSON.stringify({ handle: 'new-bot' }), AGENT, 'Bearer evil');
    expect(res.status).toBe(401);
    expect(renameHandle).not.toHaveBeenCalled();
  });
});
