import { Code } from '@connectrpc/connect';
import { AgentDetail } from '@magnet/api-contract';
import { ModelResolveStatus, ModelSource, TaskClass } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import {
  AGENT,
  USER_A,
  agentJson,
  baseUrl,
  getAgent,
  installHarness,
  listAgents,
  registryAgent,
  reject,
  resolveModel,
} from './agent-model-harness.js';
import { resolveEffectiveModel } from './agent-model.js';

installHarness();

const getOne = (): Promise<Response> =>
  fetch(`${baseUrl()}/v1/agents/${AGENT}`, { headers: { authorization: 'Bearer good-a' } });

describe('GET /v1/agents/:id effective_model', () => {
  it('reports the pinned model as source agent', async () => {
    resolveModel.mockResolvedValue({
      provider: 'anthropic',
      model: 'claude-x',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.OK,
    });
    const res = await getOne();
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toEqual({
      ...agentJson,
      effective_model: { provider: 'anthropic', model: 'claude-x', source: 'agent', status: 'ok' },
    });
    expect(AgentDetail.safeParse(json).success).toBe(true);
    expect(resolveModel).toHaveBeenCalledTimes(1);
    expect(resolveModel.mock.calls[0]?.[0]).toEqual({
      userId: USER_A,
      taskClass: TaskClass.TRIAGE,
      provider: 'anthropic',
      model: 'claude-x',
    });
  });

  it('asks for the class default of an unpinned coordinator', async () => {
    getAgent.mockResolvedValue({
      ...registryAgent,
      modelClass: 'coordinator',
      modelProvider: '',
      modelId: '',
    });
    resolveModel.mockResolvedValue({
      provider: 'openai',
      model: 'gpt-5',
      source: ModelSource.CLASS_DEFAULT,
      status: ModelResolveStatus.OK,
    });
    const body = (await (await getOne()).json()) as { effective_model: unknown };
    expect(body.effective_model).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      source: 'default',
      status: 'ok',
    });
    expect(resolveModel.mock.calls[0]?.[0]).toEqual({
      userId: USER_A,
      taskClass: TaskClass.COORDINATOR,
      provider: '',
      model: '',
    });
  });

  it('reports a Gemini class default for a user whose only connection is Gemini', async () => {
    resolveModel.mockResolvedValue({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: ModelSource.CLASS_DEFAULT,
      status: ModelResolveStatus.OK,
    });
    const body = (await (await getOne()).json()) as { effective_model: unknown };
    expect(body.effective_model).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: 'default',
      status: 'ok',
    });
  });

  it.each([
    [ModelResolveStatus.PROVIDER_NOT_CONNECTED, 'provider_not_connected'],
    [ModelResolveStatus.PROVIDER_NEEDS_REAUTH, 'provider_needs_reauth'],
    [ModelResolveStatus.MODEL_NOT_ALLOWED, 'model_not_allowed'],
  ])('passes through gateway status %s', async (status, expected) => {
    resolveModel.mockResolvedValue({
      provider: 'anthropic',
      model: 'claude-x',
      source: ModelSource.AGENT_OVERRIDE,
      status,
    });
    const body = (await (await getOne()).json()) as { effective_model: { status: string } };
    expect(body.effective_model.status).toBe(expected);
  });

  it.each([
    ['unavailable', () => reject(Code.Unavailable)],
    ['internal error', () => reject(Code.Internal)],
    ['malformed reply', () => Promise.resolve({ source: 0, status: 0 })],
  ])('is null (still 200) when the gateway is %s', async (_n, impl) => {
    resolveModel.mockImplementation(impl);
    const res = await getOne();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...agentJson, effective_model: null });
  });

  it('is null when no gateway client is configured', async () => {
    expect(await resolveEffectiveModel({ models: undefined }, USER_A, registryAgent)).toBeNull();
  });

  it('does not call the gateway for the agent list', async () => {
    listAgents.mockResolvedValue({ agents: [registryAgent], nextPageToken: '' });
    const res = await fetch(`${baseUrl()}/v1/agents`, {
      headers: { authorization: 'Bearer good-a' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agents: [agentJson], nextPageToken: '' });
    expect(resolveModel).not.toHaveBeenCalled();
  });

  it('does not resolve a model for an agent the caller cannot read', async () => {
    getAgent.mockImplementation(() => reject(Code.NotFound));
    const res = await getOne();
    const text = await res.text();
    expect(res.status).toBe(404);
    expect(JSON.parse(text)).toEqual({ code: 'not_found', message: 'agent not found' });
    expect(text).not.toContain('claude-x');
    expect(resolveModel).not.toHaveBeenCalled();
  });
});
