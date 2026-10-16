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
const AGENT = ulid();
const setAgentModel = vi.fn();
const getAgent = vi.fn();
const agentAdmin = { setAgentModel } as unknown as Client<typeof AgentAdmin>;
const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;
const good = { model_provider: 'anthropic', model_id: 'claude-x', expected_version: 2 };
const registryAgent = {
  id: AGENT,
  handle: 'h',
  status: 'active',
  modelClass: 'triage',
  definitionVersion: '3',
  modelProvider: 'anthropic',
  modelId: 'claude-x',
};
const agentJson = {
  id: AGENT,
  handle: 'h',
  status: 'active',
  modelClass: 'triage',
  version: 3,
  model_provider: 'anthropic',
  model_id: 'claude-x',
};
const INCOMPLETE = {
  code: 'model_incomplete',
  message: 'model_provider and model_id go together',
};
const UNAVAILABLE = { code: 'registry_unavailable', message: 'registry unavailable' };
let server: HttpServer;
let base: string;

function start(withAdmin: boolean): Promise<HttpServer> {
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
      agentAdmin: withAdmin ? agentAdmin : undefined,
    }),
  });
}

const put = (raw: string, id = AGENT, auth = 'Bearer good-a', origin = base): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}/model`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: raw,
  });
const putJson = (b: unknown, id = AGENT): Promise<Response> => put(JSON.stringify(b), id);
const reject = (code: Code, msg = 'x'): Promise<never> =>
  Promise.reject(new ConnectError(msg, code));
const result = async (res: Response): Promise<[number, unknown]> => [res.status, await res.json()];

beforeAll(async () => {
  server = await start(true);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  setAgentModel.mockReset();
  getAgent.mockReset();
  getAgent.mockResolvedValue(registryAgent);
});

describe('PUT /v1/agents/:id/model success', () => {
  it('sets the model and returns the full agent', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    expect(await result(await putJson(good))).toEqual([200, agentJson]);
    expect(setAgentModel).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      provider: 'anthropic',
      model: 'claude-x',
      expectedVersion: 2,
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER_A, agentId: AGENT });
  });

  it('answers 200 with the same version on a no-op', async () => {
    setAgentModel.mockResolvedValue({ changed: false });
    expect(await result(await putJson(good))).toEqual([200, agentJson]);
  });

  it('unpins with empty provider and model', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    getAgent.mockResolvedValue({ ...registryAgent, modelProvider: '', modelId: '' });
    const res = await putJson({ model_provider: '', model_id: '', expected_version: 2 });
    expect(await result(res)).toEqual([
      200,
      { ...agentJson, model_provider: null, model_id: null },
    ]);
    expect(setAgentModel).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      provider: '',
      model: '',
      expectedVersion: 2,
    });
  });
});

describe('PUT /v1/agents/:id/model validation', () => {
  it('rejects half-set models', async () => {
    for (const b of [
      { ...good, model_id: '' },
      { ...good, model_provider: '' },
    ]) {
      expect(await result(await putJson(b))).toEqual([400, INCOMPLETE]);
    }
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('checks half-set before the provider name', async () => {
    const res = await putJson({ ...good, model_provider: 'bogus', model_id: '' });
    expect(await result(res)).toEqual([400, INCOMPLETE]);
  });

  it('rejects an unknown provider', async () => {
    expect(await result(await putJson({ ...good, model_provider: 'x' }))).toEqual([
      400,
      {
        code: 'unknown_provider',
        message: 'provider must be one of anthropic, openai, openrouter',
      },
    ]);
  });

  it('rejects invalid bodies', async () => {
    const bads = [
      JSON.stringify({ provider: 'openai', model: 'm', expectedVersion: 2 }),
      JSON.stringify({ ...good, acknowledge_unevaluated: true }),
      JSON.stringify({ model_provider: 'openai', model_id: 'm' }),
      JSON.stringify({ ...good, expected_version: 2147483648 }),
      'not json',
    ];
    for (const b of bads) {
      const res = await put(b);
      const json = (await res.json()) as { code: string; message: string };
      expect(res.status).toBe(400);
      expect(json).toEqual({ code: 'invalid_body', message: expect.any(String) });
      expect(json.message.length).toBeGreaterThan(0);
    }
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('names the bad fields', async () => {
    const res = await put(JSON.stringify({ model_provider: 'openai', model_id: 'm' }));
    expect(((await res.json()) as { message: string }).message).toContain('expected_version');
  });

  it('rejects a non-ULID id', async () => {
    expect(await result(await putJson(good, 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
  });

  it('rejects an oversized body', async () => {
    const res = await putJson({ ...good, model_id: 'x'.repeat(5000) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
  });
});

describe('PUT /v1/agents/:id/model registry errors', () => {
  it('maps simple codes', async () => {
    const cases: [Code, number, string][] = [
      [Code.InvalidArgument, 400, 'invalid_argument'],
      [Code.PermissionDenied, 403, 'forbidden'],
      [Code.NotFound, 404, 'not_found'],
    ];
    for (const [code, status, name] of cases) {
      setAgentModel.mockImplementationOnce(() => reject(code, 'boom'));
      expect(await result(await putJson(good))).toEqual([status, { code: name, message: 'boom' }]);
    }
    setAgentModel.mockImplementationOnce(() => reject(Code.Unavailable, 'boom'));
    expect(await result(await putJson(good))).toEqual([502, UNAVAILABLE]);
  });

  it('maps preconditions to 422 without an agent', async () => {
    const cases = [
      ['eval_required', 'eval_required'],
      ['eval_failed', 'eval_failed'],
      ['no_active_definition', 'no_active_definition'],
      ['other', 'precondition_failed'],
    ];
    for (const [msg, code] of cases) {
      setAgentModel.mockImplementationOnce(() => reject(Code.FailedPrecondition, msg));
      expect(await result(await putJson(good))).toEqual([422, { code, message: msg }]);
    }
  });

  it('answers 409 with the current agent on a stale save', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await putJson(good))).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', agent: agentJson },
    ]);
  });

  it('answers 502 when the agent cannot be read after Aborted', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    getAgent.mockImplementationOnce(() => reject(Code.Unavailable));
    expect(await result(await putJson(good))).toEqual([502, UNAVAILABLE]);
  });

  it('answers 502 agent_read_failed when the read-back fails after a committed save', async () => {
    setAgentModel.mockResolvedValueOnce({ changed: true });
    getAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await putJson(good))).toEqual([
      502,
      {
        code: 'agent_read_failed',
        message: 'model saved; re-read the agent with GET /v1/agents/:id',
      },
    ]);
  });

  it('surfaces registry Aborted for the losing save without retrying', async () => {
    setAgentModel
      .mockResolvedValueOnce({ changed: true })
      .mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    const both = await Promise.all([putJson(good), putJson(good)]);
    const out = await Promise.all(both.map((r) => result(r)));
    expect(out.map(([s]) => s).sort()).toEqual([200, 409]);
    const loser = out.find(([s]) => s === 409);
    expect(loser?.[1]).toEqual({
      code: 'version_conflict',
      message: 'version_conflict',
      agent: agentJson,
    });
    expect(setAgentModel).toHaveBeenCalledTimes(2);
  });
});

describe('PUT /v1/agents/:id/model access', () => {
  it('answers 503 without a client', async () => {
    const s = await start(false);
    const origin = `http://127.0.0.1:${s.port}`;
    try {
      const res = await put(JSON.stringify(good), AGENT, 'Bearer good-a', origin);
      expect(await result(res)).toEqual([
        503,
        { code: 'agent_admin_unavailable', message: 'agent admin unavailable' },
      ]);
    } finally {
      await s.close();
    }
  });

  it('answers 401 with code and message when unauthenticated', async () => {
    const res = await put(JSON.stringify(good), AGENT, 'Bearer evil');
    expect(await result(res)).toEqual([
      401,
      { code: 'unauthorized', message: 'authentication required' },
    ]);
  });

  it('answers 404 for GET', async () => {
    const res = await fetch(`${base}/v1/agents/${AGENT}/model`, {
      headers: { authorization: 'Bearer good-a' },
    });
    expect(await result(res)).toEqual([404, { code: 'not_found', message: expect.any(String) }]);
  });
});
