import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { Embeddings, MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import type { GenerateDeps } from './deps.js';
import { registerEmbeddings } from './embed.js';
import { registerModelGateway } from './generate.js';
import type { ApiKeyCredential } from './vault-document.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

type Handler = (req: object, ctx: HandlerContext) => Promise<unknown>;
type Impl = Record<
  | 'generate'
  | 'listModels'
  | 'resolveModel'
  | 'routeModel'
  | 'listDecisionModels'
  | 'listEmbeddingModels',
  Handler
>;

const ctxFor = (peer: string | undefined): HandlerContext =>
  ({
    values: createContextValues().set(
      peerSpiffeId,
      peer === undefined ? undefined : spiffeId(peer),
    ),
  }) as HandlerContext;

const key: ApiKeyCredential = {
  kind: 'api_key',
  apiKey: 'sk-secret',
  keyHint: 'cret',
  connectedAt: 1,
};

function setup(over: Partial<GenerateDeps> = {}) {
  const store = {
    getConnection: vi.fn(async (_u: string, p: string) =>
      p === 'anthropic' ? { apiKey: key, authMode: 'api_key' } : undefined,
    ),
  };
  const generate = vi.fn(async () => ({
    content: [{ type: 'text', text: 'hi' }],
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  const embed = vi.fn(async () => ({ vectors: [[0.1, 0.2]], inputTokens: 2 }));
  const adapter = { generate, verify: vi.fn(), embed };
  const deps = {
    store,
    adapters: {
      anthropic: adapter,
      openai: adapter,
      openrouter: adapter,
      gemini: adapter,
      chatgpt: adapter,
    },
    oauth: {},
    subscriptionProviders: [],
    defaults: { frontier: [{ provider: 'anthropic', model: 'big' }], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn: vi.fn() },
    ...over,
  } as unknown as GenerateDeps;
  const services = new Map<string, Record<string, Handler>>();
  const router = {
    service: (svc: { typeName: string }, i: unknown) => {
      services.set(svc.typeName, i as Record<string, Handler>);
    },
  } as unknown as ConnectRouter;
  registerModelGateway(router, deps);
  registerEmbeddings(router, deps);
  const impl = services.get(ModelGateway.typeName) as Impl | undefined;
  const embedder = services.get(Embeddings.typeName);
  if (impl === undefined || embedder?.embed === undefined) throw new Error('not registered');
  return { h: impl, store, generate, embed, embedRpc: embedder.embed, services };
}

const genReq = (over: object = {}) => ({
  userId: ID,
  agentId: ID,
  taskId: '',
  taskClass: TaskClass.COORDINATOR,
  system: 'sys',
  maxTokens: 0,
  messages: [{ role: MessageRole.USER, text: 'hello' }],
  ...over,
});
const listReq = { userId: ID };
const embedReq = { userId: ID, provider: 'anthropic', model: 'embed-small', inputs: ['hi'] };
const resolveReq = { userId: ID, taskClass: TaskClass.COORDINATOR, provider: '', model: '' };
const routeReq = {
  userId: ID,
  tiers: [],
  decider: '',
  parentProvider: 'anthropic',
  parentModel: 'big',
  taskClass: TaskClass.UNSPECIFIED,
  complexityHint: '',
  brief: '',
  grantedToolNames: [],
  allowStronger: false,
};

const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('MODEL_GATEWAY_CALLERS', () => {
  it('allows agent-worker for generate and platform-api for list/resolve', () => {
    expect(MODEL_GATEWAY_CALLERS.generate).toEqual([spiffeId('agent-worker')]);
    expect(MODEL_GATEWAY_CALLERS.listModels).toEqual([spiffeId('platform-api')]);
    expect(MODEL_GATEWAY_CALLERS.resolveModel).toEqual([spiffeId('platform-api')]);
    expect(MODEL_GATEWAY_CALLERS.userSecrets).toEqual([spiffeId('platform-api')]);
    expect(MODEL_GATEWAY_CALLERS.routeModel).toEqual([spiffeId('agent-runtime')]);
    expect(MODEL_GATEWAY_CALLERS.listDecisionModels).toEqual([spiffeId('platform-api')]);
    expect(MODEL_GATEWAY_CALLERS.listEmbeddingModels).toEqual([spiffeId('platform-api')]);
    expect(MODEL_GATEWAY_CALLERS.embed).toEqual([spiffeId('memory-engine')]);
  });
});

describe('ModelGateway caller allowlist', () => {
  it('Generate is allowed for agent-worker only', async () => {
    const { h, generate } = setup();
    const res = (await h.generate(genReq(), ctxFor('agent-worker'))) as { text: string };
    expect(res.text).toBe('hi');
    expect(generate).toHaveBeenCalledTimes(1);
    for (const peer of ['platform-api', 'agent-runtime']) {
      expect(await codeOf(h.generate(genReq(), ctxFor(peer)))).toBe(Code.PermissionDenied);
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('ListModels and ResolveModel are allowed for platform-api only', async () => {
    const { h } = setup();
    await expect(h.listModels(listReq, ctxFor('platform-api'))).resolves.toBeDefined();
    await expect(h.resolveModel(resolveReq, ctxFor('platform-api'))).resolves.toBeDefined();
    for (const peer of ['agent-worker', 'agent-runtime']) {
      expect(await codeOf(h.listModels(listReq, ctxFor(peer)))).toBe(Code.PermissionDenied);
      expect(await codeOf(h.resolveModel(resolveReq, ctxFor(peer)))).toBe(Code.PermissionDenied);
    }
  });

  it('RouteModel is allowed for agent-runtime only', async () => {
    const { h, store } = setup();
    await expect(h.routeModel(routeReq, ctxFor('agent-runtime'))).resolves.toBeDefined();
    store.getConnection.mockClear();
    for (const peer of ['platform-api', 'agent-worker']) {
      expect(await codeOf(h.routeModel(routeReq, ctxFor(peer)))).toBe(Code.PermissionDenied);
    }
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('ListDecisionModels is allowed for platform-api only', async () => {
    const { h } = setup();
    await expect(h.listDecisionModels(listReq, ctxFor('platform-api'))).resolves.toBeDefined();
    for (const peer of ['agent-runtime', 'agent-worker']) {
      const res = h.listDecisionModels(listReq, ctxFor(peer));
      expect(await codeOf(res)).toBe(Code.PermissionDenied);
    }
  });

  it('ListEmbeddingModels is allowed for platform-api only', async () => {
    const { h } = setup();
    await expect(h.listEmbeddingModels(listReq, ctxFor('platform-api'))).resolves.toBeDefined();
    for (const peer of ['agent-runtime', 'agent-worker', 'memory-engine']) {
      const res = h.listEmbeddingModels(listReq, ctxFor(peer));
      expect(await codeOf(res)).toBe(Code.PermissionDenied);
    }
  });

  it('Embed is allowed for memory-engine only', async () => {
    const { embedRpc, embed, store } = setup();
    const res = (await embedRpc(embedReq, ctxFor('memory-engine'))) as { dimensions: number };
    expect(res.dimensions).toBe(2);
    expect(embed).toHaveBeenCalledTimes(1);
    store.getConnection.mockClear();
    for (const peer of ['agent-worker', 'platform-api']) {
      expect(await codeOf(embedRpc(embedReq, ctxFor(peer)))).toBe(Code.PermissionDenied);
    }
    expect(store.getConnection).not.toHaveBeenCalled();
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it('memory-engine is denied on every RPC but Embed', async () => {
    const { services, store, generate } = setup();
    const others = [...services].flatMap(([svc, methods]) =>
      Object.entries(methods).filter(
        ([name]) => !(svc === Embeddings.typeName && name === 'embed'),
      ),
    );
    expect(others.length).toBeGreaterThan(5);
    for (const [, handler] of others) {
      const req = { ...genReq(), ...routeReq, provider: '' };
      expect(await codeOf(handler(req, ctxFor('memory-engine')))).toBe(Code.PermissionDenied);
    }
    expect(store.getConnection).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('a denied caller never reaches Vault or a provider', async () => {
    const { h, store, generate } = setup();
    await codeOf(h.generate(genReq(), ctxFor('platform-api')));
    await codeOf(h.listModels(listReq, ctxFor('agent-worker')));
    await codeOf(h.resolveModel(resolveReq, ctxFor('agent-worker')));
    expect(store.getConnection).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it('checks the caller before validating the request', async () => {
    const { h } = setup();
    const bad = genReq({ userId: 'nope' });
    expect(await codeOf(h.generate(bad, ctxFor('platform-api')))).toBe(Code.PermissionDenied);
    expect(await codeOf(h.generate(bad, ctxFor('agent-worker')))).toBe(Code.InvalidArgument);
    const badList = { userId: 'nope' };
    expect(await codeOf(h.listModels(badList, ctxFor('agent-worker')))).toBe(Code.PermissionDenied);
    expect(await codeOf(h.listModels(badList, ctxFor('platform-api')))).toBe(Code.InvalidArgument);
  });

  it('allows a plaintext (no peer) call outside production', async () => {
    const { h } = setup();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    await expect(h.listModels(listReq, ctxFor(undefined))).resolves.toBeDefined();
    await expect(h.generate(genReq(), ctxFor(undefined))).resolves.toBeDefined();
  });

  it('denies a call with no peer identity in production', async () => {
    const { h, store } = setup();
    vi.stubEnv('NODE_ENV', 'production');
    expect(await codeOf(h.generate(genReq(), ctxFor(undefined)))).toBe(Code.PermissionDenied);
    expect(await codeOf(h.listModels(listReq, ctxFor(undefined)))).toBe(Code.PermissionDenied);
    expect(await codeOf(h.resolveModel(resolveReq, ctxFor(undefined)))).toBe(Code.PermissionDenied);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('deps.callers overrides the allowed callers per RPC', async () => {
    const { h } = setup({ callers: { generate: [spiffeId('platform-api')] } });
    await expect(h.generate(genReq(), ctxFor('platform-api'))).resolves.toBeDefined();
    expect(await codeOf(h.generate(genReq(), ctxFor('agent-worker')))).toBe(Code.PermissionDenied);
    await expect(h.listModels(listReq, ctxFor('platform-api'))).resolves.toBeDefined();
  });
});
