import { Code } from '@connectrpc/connect';
import { MODEL_SELECTION_FIXTURES, loadModelSelectionFixture } from '@magnet/api-contract/fixtures';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  INCOMPLETE,
  UNAVAILABLE,
  USER_A,
  agentJson,
  baseUrl,
  getAgent,
  good,
  installHarness,
  listModels,
  put,
  putJson,
  registryAgent,
  reject,
  result,
  setAgentModel,
  start,
} from './agent-model-harness.js';

const MODEL_MAX = 256;

installHarness();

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
      acknowledge: false,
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
    const res = await putJson({ provider: '', model: '', expected_version: 2 });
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
      acknowledge: false,
    });
    expect(listModels).not.toHaveBeenCalled();
  });

  it('saves a valid OpenRouter model and forwards acknowledge', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    const model = 'meta-llama/llama-3.1-70b-instruct';
    const res = await putJson({
      provider: 'openrouter',
      model,
      expected_version: 2,
      acknowledge: true,
    });
    expect(res.status).toBe(200);
    expect(listModels).toHaveBeenCalledWith({ userId: USER_A });
    expect(setAgentModel).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      provider: 'openrouter',
      model,
      expectedVersion: 2,
      acknowledge: true,
    });
  });
});

describe('PUT /v1/agents/:id/model with a Gemini model', () => {
  const gemini = { provider: 'gemini', model: 'gemini-4-hydrogen', expected_version: 2 };

  it('saves a Gemini model the Gemini connection lists', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    listModels.mockResolvedValueOnce({
      models: [{ provider: 'gemini', model: 'gemini-4-hydrogen' }],
      degraded: false,
    });
    expect((await putJson(gemini)).status).toBe(200);
    expect(setAgentModel).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      expectedVersion: 2,
      acknowledge: false,
    });
  });

  it('refuses a Gemini model when the user has no Gemini connection (not in the list)', async () => {
    const res = await putJson(gemini);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'model_not_available' });
    expect(setAgentModel).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/agents/:id/model catalogue validation', () => {
  it('rejects a model outside the catalogue with the contract fixture body', async () => {
    const res = await putJson({ ...good, model: 'nope' });
    const name = 'set-model.400-model-not-available.json';
    expect(await result(res)).toEqual([400, loadModelSelectionFixture(name)]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('requires the same provider as well as the model id', async () => {
    const res = await putJson({ ...good, provider: 'openai' });
    expect(res.status).toBe(400);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('answers 503 when the gateway is unavailable', async () => {
    listModels.mockImplementationOnce(() => reject(Code.Unavailable, 'down'));
    expect(await result(await putJson(good))).toEqual([
      503,
      { code: 'unavailable', message: 'model gateway unavailable' },
    ]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('answers 503 (not 400) when the catalogue is degraded and the model is not listed', async () => {
    listModels.mockResolvedValueOnce({ models: [], degraded: true });
    expect(await result(await putJson(good))).toEqual([
      503,
      { code: 'unavailable', message: 'model gateway unavailable' },
    ]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('still saves a listed model when the catalogue is degraded', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    listModels.mockResolvedValueOnce({
      models: [{ provider: 'anthropic', model: 'claude-x' }],
      degraded: true,
    });
    expect((await putJson(good)).status).toBe(200);
  });

  it('keeps 400 model_not_available for a healthy catalogue without the model', async () => {
    listModels.mockResolvedValueOnce({ models: [], degraded: false });
    const res = await putJson(good);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'model_not_available' });
  });

  it('answers 502 on any other gateway error', async () => {
    listModels.mockImplementationOnce(() => reject(Code.Internal, 'boom'));
    expect(await result(await putJson(good))).toEqual([
      502,
      { code: 'bad_gateway', message: 'model gateway error' },
    ]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });
});

describe('PUT /v1/agents/:id/model validation', () => {
  it('rejects half-set models', async () => {
    for (const b of [
      { ...good, model: '' },
      { ...good, provider: '' },
    ]) {
      expect(await result(await putJson(b))).toEqual([400, INCOMPLETE]);
    }
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('checks half-set before the provider name', async () => {
    const res = await putJson({ ...good, provider: 'bogus', model: '' });
    expect(await result(res)).toEqual([400, INCOMPLETE]);
  });

  it('rejects an unknown provider', async () => {
    expect(await result(await putJson({ ...good, provider: 'x' }))).toEqual([
      400,
      {
        code: 'unknown_provider',
        message: 'provider must be one of anthropic, openai, openrouter, gemini',
      },
    ]);
  });

  it('rejects invalid bodies', async () => {
    const bads = [
      JSON.stringify({ provider: 'openai', model: 'm', expectedVersion: 2 }),
      JSON.stringify({ ...good, acknowledge_unevaluated: true }),
      JSON.stringify({ provider: 'openai', model: 'm' }),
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

  it('rejects expected_version 0 as invalid_body naming the field', async () => {
    const res = await putJson({ ...good, expected_version: 0 });
    expect(await result(res)).toEqual([
      400,
      { code: 'invalid_body', message: 'invalid fields: expected_version' },
    ]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('rejects a 257-char model as invalid_body', async () => {
    const res = await putJson({ ...good, model: 'm'.repeat(MODEL_MAX + 1) });
    expect(await result(res)).toEqual([
      400,
      { code: 'invalid_body', message: 'invalid fields: model' },
    ]);
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('accepts a 256-char model', async () => {
    setAgentModel.mockResolvedValue({ changed: true });
    const res = await putJson({ ...good, model: 'm'.repeat(MODEL_MAX) });
    expect(res.status).toBe(200);
  });

  it('names the bad fields', async () => {
    const res = await put(JSON.stringify({ provider: 'openai', model: 'm' }));
    expect(((await res.json()) as { message: string }).message).toContain('expected_version');
  });

  it('rejects the legacy model_provider/model_id body', async () => {
    const legacy = { model_provider: 'anthropic', model_id: 'claude-x', expected_version: 2 };
    const [status, json] = await result(await putJson(legacy));
    expect(status).toBe(400);
    expect(json).toMatchObject({ code: 'invalid_body' });
    expect(setAgentModel).not.toHaveBeenCalled();
  });

  it('rejects a non-ULID id', async () => {
    expect(await result(await putJson(good, 'nope'))).toEqual([
      400,
      { code: 'invalid_id', message: 'invalid agent id' },
    ]);
  });

  it('rejects an oversized body', async () => {
    const res = await putJson({ ...good, model: 'x'.repeat(5000) });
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
    const down = await putJson(good);
    expect(down.headers.get('retry-after')).toBe('5');
    expect(await result(down)).toEqual([503, UNAVAILABLE]);
    setAgentModel.mockImplementationOnce(() => reject(Code.Internal, 'boom'));
    const broken = await putJson(good);
    expect(broken.headers.get('retry-after')).toBeNull();
    expect(await result(broken)).toEqual([502, UNAVAILABLE]);
  });

  it('maps preconditions to 422 without an agent', async () => {
    const cases = [
      ['no_active_definition', 'no_active_definition'],
      ['other', 'precondition_failed'],
    ];
    for (const [msg, code] of cases) {
      setAgentModel.mockImplementationOnce(() => reject(Code.FailedPrecondition, msg));
      expect(await result(await putJson(good))).toEqual([422, { code, message: msg }]);
    }
    expect(setAgentModel.mock.calls[0]?.[0]).toMatchObject({ acknowledge: false });
  });

  it('answers 409 with the current agent on a stale save', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await putJson(good))).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', agent: agentJson },
    ]);
  });

  it('answers 503 when the agent cannot be read after Aborted', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    getAgent.mockImplementationOnce(() => reject(Code.Unavailable));
    const res = await putJson(good);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await result(res)).toEqual([503, UNAVAILABLE]);
  });

  it('answers 502 when the read after Aborted fails for another reason', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    getAgent.mockImplementationOnce(() => reject(Code.Internal));
    expect(await result(await putJson(good))).toEqual([502, UNAVAILABLE]);
  });

  it('answers 502 agent_read_failed when the read-back fails after a committed save', async () => {
    setAgentModel.mockResolvedValueOnce({ changed: true });
    getAgent.mockImplementationOnce(() => reject(Code.Aborted, 'version_conflict'));
    const name = 'set-model.502-read-failed.json';
    const [status, json] = await result(await putJson(good));
    expect(status).toBe(MODEL_SELECTION_FIXTURES[name].status);
    expect(json).toEqual(loadModelSelectionFixture(name));
    expect(json).toEqual({
      code: 'agent_read_failed',
      message: 'model saved; re-read the agent with GET /v1/agents/:id',
    });
  });

  it('registry_unavailable 502 is not the read-failed fixture', async () => {
    setAgentModel.mockImplementationOnce(() => reject(Code.Internal));
    const [status, json] = await result(await putJson(good));
    expect(status).toBe(MODEL_SELECTION_FIXTURES['set-model.502-read-failed.json'].status);
    expect(json).not.toEqual(loadModelSelectionFixture('set-model.502-read-failed.json'));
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
    const res = await fetch(`${baseUrl()}/v1/agents/${AGENT}/model`, {
      headers: { authorization: 'Bearer good-a' },
    });
    expect(await result(res)).toEqual([404, { code: 'not_found', message: expect.any(String) }]);
  });
});
