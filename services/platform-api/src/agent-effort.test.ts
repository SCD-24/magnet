import { Code } from '@connectrpc/connect';
import { ModelResolveStatus, ModelSource } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  agentJson,
  baseUrl,
  getAgent,
  installHarness,
  listModels,
  registryAgent,
  reject,
  resolveModel,
  result,
  setAgentEffort,
  start,
} from './agent-model-harness.js';

installHarness();

const body = { effort: 'high', expected_version: 3 };
const put = (b: unknown, id = AGENT, origin = baseUrl()): Promise<Response> =>
  fetch(`${origin}/v1/agents/${id}/effort`, {
    method: 'PUT',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
    body: JSON.stringify(b),
  });
const catalogue = (supportsEffort: boolean, degraded = false, provider = 'anthropic') => ({
  models: [{ provider, model: 'claude-x', supportsEffort }],
  degraded,
});

describe('PUT /v1/agents/:id/effort', () => {
  it('saves the effort and returns the agent with it', async () => {
    listModels.mockResolvedValue(catalogue(true));
    getAgent.mockResolvedValue({ ...registryAgent, effort: 'high' });
    expect(await result(await put(body))).toEqual([200, { ...agentJson, effort: 'high' }]);
    expect(setAgentEffort).toHaveBeenCalledWith({
      userId: USER_A,
      agentId: AGENT,
      effort: 'high',
      expectedVersion: 3,
    });
  });

  it('clears with null as an empty string, without asking the catalogue', async () => {
    getAgent.mockResolvedValue({ ...registryAgent, effort: '' });
    const res = await put({ effort: null, expected_version: 3 });
    expect(await result(res)).toEqual([200, agentJson]);
    expect(setAgentEffort).toHaveBeenCalledWith(expect.objectContaining({ effort: '' }));
    expect(listModels).not.toHaveBeenCalled();
  });

  it('refuses a model without effort support with 422', async () => {
    listModels.mockResolvedValue(catalogue(false));
    const [status, json] = await result(await put(body));
    expect([status, json]).toEqual([422, expect.objectContaining({ code: 'effort_unsupported' })]);
    expect(setAgentEffort).not.toHaveBeenCalled();
  });

  it('checks the resolved model of an unpinned agent', async () => {
    getAgent.mockResolvedValue({ ...registryAgent, modelProvider: '', modelId: '' });
    resolveModel.mockResolvedValue({
      provider: 'openai',
      model: 'claude-x',
      source: ModelSource.CLASS_DEFAULT,
      status: ModelResolveStatus.OK,
    });
    listModels.mockResolvedValue(catalogue(false, false, 'openai'));
    expect((await put(body)).status).toBe(422);
  });

  it('answers 503 when an unpinned agent’s model cannot be resolved', async () => {
    getAgent.mockResolvedValue({ ...registryAgent, modelProvider: '', modelId: '' });
    resolveModel.mockImplementation(() => reject(Code.Unavailable));
    expect((await put(body)).status).toBe(503);
    expect(setAgentEffort).not.toHaveBeenCalled();
  });

  it('answers 503 for an unsupported answer from a degraded catalogue', async () => {
    listModels.mockResolvedValue(catalogue(false, true));
    expect((await put(body)).status).toBe(503);
    expect(setAgentEffort).not.toHaveBeenCalled();
  });

  it('saves when the catalogue does not list the model', async () => {
    listModels.mockResolvedValue({ models: [], degraded: false });
    expect((await put(body)).status).toBe(200);
  });

  it.each([
    ['unknown level', { effort: 'max', expected_version: 3 }],
    ['missing effort', { expected_version: 3 }],
    ['version below 1', { effort: 'low', expected_version: 0 }],
    ['version above int32', { effort: 'low', expected_version: 2_147_483_648 }],
    ['unknown key', { ...body, model: 'm' }],
  ])('rejects %s with 400', async (_name, b) => {
    expect((await put(b)).status).toBe(400);
    expect(setAgentEffort).not.toHaveBeenCalled();
  });

  it('rejects a malformed agent id', async () => {
    expect((await put(body, 'nope')).status).toBe(400);
  });

  it('answers 404 for an unknown agent', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound));
    expect((await put(body)).status).toBe(404);
    expect(setAgentEffort).not.toHaveBeenCalled();
  });

  it('answers 409 with the current agent on a stale version', async () => {
    listModels.mockResolvedValue(catalogue(true));
    setAgentEffort.mockImplementation(() => reject(Code.Aborted, 'version_conflict'));
    expect(await result(await put(body))).toEqual([
      409,
      { code: 'version_conflict', message: 'version_conflict', agent: agentJson },
    ]);
  });

  it('answers 502 agent_read_failed when only the read-back fails', async () => {
    getAgent.mockImplementation(() => reject(Code.Unavailable));
    const res = await put({ effort: null, expected_version: 3 });
    expect(await result(res)).toEqual([
      502,
      expect.objectContaining({ code: 'agent_read_failed' }),
    ]);
  });

  it('answers 503 without an AgentAdmin client', async () => {
    const server = await start(false);
    try {
      const res = await put(body, AGENT, `http://127.0.0.1:${server.port}`);
      expect(res.status).toBe(503);
    } finally {
      await server.close();
    }
  });
});
