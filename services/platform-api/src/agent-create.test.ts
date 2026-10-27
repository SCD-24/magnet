import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { CreateAgentRequest, DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { TaskClass } from '@magnet/guard-proto';
import type { AgentAdmin, Agents, ModelGateway } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCreateSpec } from './agent-create.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const USER = ulid();
const AGENT = ulid();
const createAgent = vi.fn();
const resolveHandle = vi.fn();
const getDefinition = vi.fn();
const getAgent = vi.fn();
const listModels = vi.fn();
const admin = { createAgent, resolveHandle, getDefinition } as unknown as Client<typeof AgentAdmin>;
const agents = { getAgent, listAgents: vi.fn() } as unknown as Client<typeof Agents>;
const models = { listModels } as unknown as Client<typeof ModelGateway>;

const option = (provider: string, model: string, defaultFor: TaskClass[] = []): object => ({
  provider,
  model,
  displayName: model,
  defaultFor,
  contextLength: 0,
});
const CATALOGUE = [
  option('openai', 'gpt-4o'),
  option('anthropic', 'claude-sonnet-4-5', [TaskClass.COORDINATOR]),
];
const registryAgent = {
  id: AGENT,
  handle: '@alice-dev',
  status: 'active',
  name: 'Alice',
  description: 'Software developer.',
  instructions: 'You are a software developer.',
  modelClass: 'coordinator',
  definitionVersion: '1',
  modelProvider: 'anthropic',
  modelId: 'claude-sonnet-4-5',
};
const agentJson = {
  id: AGENT,
  handle: '@alice-dev',
  status: 'active',
  title: 'Alice',
  description: 'Software developer.',
  instructions: 'You are a software developer.',
  modelClass: 'coordinator',
  version: 1,
  model_provider: 'anthropic',
  model_id: 'claude-sonnet-4-5',
};
const body = { handle: 'alice-dev', title: 'Alice', role: 'dev' };
const DEFAULT_MODEL = { provider: 'anthropic', id: 'claude-sonnet-4-5' };
const defaultSpec = {
  name: 'Alice',
  description: 'Software developer.',
  instructions: expect.stringContaining('software developer') as unknown,
  model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
  tools: DEFAULT_AGENT_TOOLS,
};
const specBytes = (spec: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(spec));

let server: HttpServer;
let base = '';

function start(withAdmin: boolean, withModels = true): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER }, USER),
      agents,
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      agentAdmin: withAdmin ? admin : undefined,
      models: withModels ? models : undefined,
    }),
  });
}

const post = (
  raw: unknown,
  headers: Record<string, string> = {},
  origin = base,
): Promise<Response> =>
  fetch(`${origin}/v1/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer good-a', 'content-type': 'application/json', ...headers },
    body: typeof raw === 'string' ? raw : JSON.stringify(raw),
  });
const reject = (code: Code): Promise<never> => Promise.reject(new ConnectError('x', code));
const sentSpec = (): unknown =>
  JSON.parse(
    new TextDecoder().decode((createAgent.mock.calls[0]?.[0] as { specJson: Uint8Array }).specJson),
  );

beforeAll(async () => {
  server = await start(true);
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server.close());
beforeEach(() => {
  for (const m of [createAgent, resolveHandle, getDefinition, getAgent, listModels]) m.mockReset();
  listModels.mockResolvedValue({ models: CATALOGUE, degraded: false });
  createAgent.mockResolvedValue({ id: AGENT, handle: '@alice-dev' });
  getAgent.mockResolvedValue(registryAgent);
});

describe('POST /v1/agents', () => {
  it('creates, reads back via Agents.getAgent, and answers 201 with Location', async () => {
    const res = await post({ ...body, provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toBe(`/v1/agents/${AGENT}`);
    expect(await res.json()).toEqual(agentJson);
    expect(createAgent).toHaveBeenCalledWith({
      userId: USER,
      handle: '@alice-dev',
      specJson: expect.any(Uint8Array) as unknown,
    });
    expect(getAgent).toHaveBeenCalledWith({ userId: USER, agentId: AGENT });
    expect(sentSpec()).toEqual(defaultSpec);
  });

  it('starts every new agent with the first-party tools in its allowlist', async () => {
    for (const role of ['coordinator', 'dev', 'design', 'qa', 'pm', 'custom']) {
      createAgent.mockClear();
      expect((await post({ handle: 'alice-dev', role })).status).toBe(201);
      expect((sentSpec() as { tools: unknown }).tools).toEqual([
        { tool_id: 'web_fetch', version: 1, actions: ['fetch'] },
        { tool_id: 'web_search', version: 1, actions: ['search'] },
        { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] },
      ]);
    }
  });

  it('gives each spec its own copy of the default tools', () => {
    const a = buildCreateSpec(CreateAgentRequest.parse(body), null);
    a.tools[0]?.actions.push('mutated');
    expect(buildCreateSpec(CreateAgentRequest.parse(body), null).tools[0]?.actions).toEqual([
      'fetch',
    ]);
  });

  it('normalizes the handle and defaults the title to it', async () => {
    const res = await post({ handle: '@Alice-QA', role: 'qa' });
    expect(res.status).toBe(201);
    expect(createAgent.mock.calls[0]?.[0]).toMatchObject({ handle: '@alice-qa' });
    expect(sentSpec()).toMatchObject({
      name: 'alice-qa',
      description: 'Quality assurance engineer.',
    });
  });

  it('uses the registry default instructions and no description for custom', async () => {
    await post({ handle: 'alice-dev', role: 'custom' });
    const spec = sentSpec() as Record<string, unknown>;
    expect(spec.instructions).toBe('You are a helpful assistant. Answer concisely and accurately.');
    expect(spec).not.toHaveProperty('description');
  });

  it('picks the COORDINATOR default model when none is given', async () => {
    expect((await post(body)).status).toBe(201);
    expect(sentSpec()).toMatchObject({ model: { provider: 'anthropic', id: 'claude-sonnet-4-5' } });
  });

  it('omits the model when the catalogue has no COORDINATOR default', async () => {
    listModels.mockResolvedValue({ models: [CATALOGUE[0]], degraded: false });
    expect((await post(body)).status).toBe(201);
    expect(sentSpec()).not.toHaveProperty('model');
  });

  it('omits the model when no gateway is configured', async () => {
    const s = await start(true, false);
    try {
      expect((await post(body, {}, `http://127.0.0.1:${s.port}`)).status).toBe(201);
      expect(sentSpec()).not.toHaveProperty('model');
    } finally {
      await s.close();
    }
  });

  it('keeps an explicit model instead of the default', async () => {
    await post({ ...body, provider: 'openai', model: 'gpt-4o' });
    expect(sentSpec()).toMatchObject({ model: { provider: 'openai', id: 'gpt-4o' } });
  });

  it('answers 503 unavailable when the gateway fails on the default lookup', async () => {
    listModels.mockRejectedValue(new ConnectError('x', Code.Unavailable));
    const res = await post(body);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe('unavailable');
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe('POST /v1/agents validation', () => {
  it.each([
    ['bad_json', '{nope'],
    ['unknown role', { ...body, role: 'admin' }],
    ['missing role', { handle: 'alice-dev' }],
    ['user_id', { ...body, user_id: USER }],
    ['owner_id', { ...body, owner_id: USER }],
    ['empty title', { ...body, title: '' }],
    ['non-string handle', { ...body, handle: 5 }],
  ])('400 invalid_body for %s', async (_name, raw) => {
    const res = await post(raw);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it.each(['a b', 'alice_dev', 'ab', 'a'.repeat(33), '-alice', 'alice-', '', '@everyone'])(
    '400 invalid_handle for %j',
    async (handle) => {
      const res = await post({ ...body, handle });
      expect(res.status).toBe(400);
      const { code, message } = (await res.json()) as { code: string; message: string };
      expect(code).toBe('invalid_handle');
      // '@everyone' is well-formed but reserved (#377).
      expect(message).toMatch(handle === '@everyone' ? /reserved/ : /3-32/);
      expect(createAgent).not.toHaveBeenCalled();
    },
  );

  it('400 model_incomplete for a provider without a model, and the reverse', async () => {
    for (const extra of [{ provider: 'anthropic' }, { model: 'claude-sonnet-4-5' }]) {
      const res = await post({ ...body, ...extra });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('model_incomplete');
    }
  });

  it('400 unknown_provider', async () => {
    const res = await post({ ...body, provider: 'acme', model: 'x' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('unknown_provider');
  });

  it('400 model_not_available when the pair is not in the catalogue', async () => {
    const res = await post({ ...body, provider: 'openai', model: 'nope' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('model_not_available');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('413 when the body is too large', async () => {
    const res = await post({ ...body, title: 't'.repeat(5000) });
    expect(res.status).toBe(413);
  });

  it.each(['', 'k'.repeat(129)])('400 invalid_body for Idempotency-Key %j', async (key) => {
    const res = await post(body, { 'idempotency-key': key });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('401 without a bearer token', async () => {
    const res = await fetch(`${base}/v1/agents`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
  });
});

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
