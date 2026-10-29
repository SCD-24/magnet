import { Code, ConnectError } from '@connectrpc/connect';
import { CreateAgentRequest } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildCreateSpec } from './agent-create.js';
import {
  AGENT,
  agentJson,
  body,
  createAgent,
  DEFAULT_MODEL,
  getAgent,
  getDefinition,
  installHarness,
  listModels,
  option,
  post,
  reject,
  resolveHandle,
  specBytes,
  start,
  USER,
} from './agent-create-harness.js';

installHarness();

describe('POST /v1/agents registry outcomes', () => {
  it('503 agent_admin_unavailable without the admin client', async () => {
    const s = await start(false);
    try {
      const res = await post(body, {}, `http://127.0.0.1:${s.port}`);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe('agent_admin_unavailable');
    } finally {
      await s.close();
    }
  });

  it('409 handle_taken on AlreadyExists without an Idempotency-Key', async () => {
    createAgent.mockImplementation(() => reject(Code.AlreadyExists));
    const res = await post(body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'handle_taken', message: 'handle is already taken' });
    expect(resolveHandle).not.toHaveBeenCalled();
  });

  it('503 registry_unavailable with Retry-After when the registry is unavailable', async () => {
    createAgent.mockImplementation(() => reject(Code.Unavailable));
    const res = await post(body);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(((await res.json()) as { code: string }).code).toBe('registry_unavailable');
  });

  it('503 registry_unavailable when the registry call times out', async () => {
    createAgent.mockImplementation(() => reject(Code.DeadlineExceeded));
    const res = await post(body);
    expect([res.status, res.headers.get('retry-after')]).toEqual([503, '5']);
  });

  it('502 registry_unavailable on other registry errors', async () => {
    createAgent.mockImplementation(() => reject(Code.Internal));
    const res = await post(body);
    expect(res.status).toBe(502);
    expect(res.headers.get('retry-after')).toBeNull();
    expect(((await res.json()) as { code: string }).code).toBe('registry_unavailable');
  });

  it('400 invalid_argument when the registry rejects the spec', async () => {
    createAgent.mockImplementation(() => reject(Code.InvalidArgument));
    expect((await post(body)).status).toBe(400);
  });

  it('502 agent_read_failed when the read-back fails after a committed create', async () => {
    getAgent.mockRejectedValue(new ConnectError('x', Code.Unavailable));
    const res = await post(body);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code: string }).code).toBe('agent_read_failed');
  });
});

describe('POST /v1/agents idempotent replay', () => {
  const key = { 'idempotency-key': 'k-1' };
  beforeEach(() => {
    createAgent.mockImplementation(() => reject(Code.AlreadyExists));
    resolveHandle.mockResolvedValue({
      agentId: AGENT,
      canonicalHandle: '@alice-dev',
      redirected: false,
    });
  });
  const storeSpec = (spec: unknown): void => {
    getDefinition.mockResolvedValue({ agentId: AGENT, version: 1, specJson: specBytes(spec) });
  };

  it('200 with the same agent when the stored version 1 spec matches', async () => {
    // Stored key order differs from the built spec on purpose.
    const built = buildCreateSpec(CreateAgentRequest.parse(body), DEFAULT_MODEL);
    storeSpec(Object.fromEntries(Object.entries(built).reverse()));
    const res = await post(body, key);
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBe(`/v1/agents/${AGENT}`);
    expect(await res.json()).toEqual(agentJson);
    expect(resolveHandle).toHaveBeenCalledWith({ handle: '@alice-dev' });
    expect(getDefinition).toHaveBeenCalledWith({ userId: USER, agentId: AGENT, version: 1 });
  });

  it('409 when the stored spec differs', async () => {
    storeSpec({ name: 'Other', instructions: 'x', tools: [] });
    const res = await post(body, key);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('handle_taken');
  });

  it('409 when the handle is only a redirect', async () => {
    resolveHandle.mockResolvedValue({ agentId: AGENT, canonicalHandle: '@new', redirected: true });
    expect((await post(body, key)).status).toBe(409);
    expect(getDefinition).not.toHaveBeenCalled();
  });

  it('409 when the agent is not the caller (definition not found)', async () => {
    getDefinition.mockImplementation(() => reject(Code.NotFound));
    expect((await post(body, key)).status).toBe(409);
  });

  it('409 when the handle cannot be resolved', async () => {
    resolveHandle.mockImplementation(() => reject(Code.NotFound));
    expect((await post(body, key)).status).toBe(409);
  });

  it('503 when the replay lookup finds the registry unavailable', async () => {
    resolveHandle.mockImplementation(() => reject(Code.Unavailable));
    const res = await post(body, key);
    expect([res.status, res.headers.get('retry-after')]).toEqual([503, '5']);
  });

  it('502 when the replay lookup fails for another reason', async () => {
    resolveHandle.mockImplementation(() => reject(Code.Internal));
    expect((await post(body, key)).status).toBe(502);
  });

  it('409 when the catalogue default changed between the attempts', async () => {
    storeSpec(buildCreateSpec(CreateAgentRequest.parse(body), DEFAULT_MODEL));
    listModels.mockResolvedValue({
      models: [option('openai', 'gpt-4o', [TaskClass.COORDINATOR])],
      degraded: false,
    });
    expect((await post(body, key)).status).toBe(409);
  });
});
