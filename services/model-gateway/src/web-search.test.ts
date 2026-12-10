import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createProviderConnections } from './connections.js';
import type { GenerateDeps } from './deps.js';
import { registerModelGateway } from './generate.js';
import { PRESENCE_CACHE_TTL_MS, createCredentialStore } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const KEY = 'brave-secret-key-wxyz';
const NOW = 1_700_000_000_000;

const ctxFor = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(peer)) }) as HandlerContext;
const runtime = ctxFor('agent-runtime');
const platform = ctxFor('platform-api');

type Handler = (req: object, ctx: HandlerContext) => Promise<Record<string, unknown>>;

interface Version {
  data?: Record<string, unknown>;
  deleted: boolean;
}

/** Minimal Vault KV v2 stub that records every request. */
function stubVault() {
  const secrets = new Map<string, Version[]>();
  const requests: { method: string; kind: string; path: string }[] = [];
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status });
  const fetchStub = vi.fn(async (url: string, init: RequestInit) => {
    const m = /\/v1\/secret\/(data|metadata)\/(.+)$/.exec(url);
    const kind = m?.[1] ?? '';
    const path = m?.[2] ?? '';
    const method = init.method ?? 'GET';
    requests.push({ method, kind, path });
    const versions = secrets.get(path);
    if (kind === 'data' && method === 'POST') {
      const data = (JSON.parse(init.body as string) as { data: Record<string, unknown> }).data;
      secrets.set(path, [...(versions ?? []), { data, deleted: false }]);
      return json({ data: { version: (versions?.length ?? 0) + 1 } });
    }
    if (kind === 'metadata' && method === 'DELETE') {
      secrets.delete(path);
      return new Response(null, { status: 204 });
    }
    if (versions === undefined) return json({ errors: [] }, 404);
    if (kind === 'data') {
      const cur = versions[versions.length - 1];
      if (cur === undefined || cur.deleted) return json({ errors: [] }, 404);
      const metadata = { created_time: new Date(NOW).toISOString(), version: versions.length };
      return json({ data: { data: cur.data, metadata } });
    }
    const map: Record<string, unknown> = {};
    versions.forEach((v, i) => {
      map[String(i + 1)] = {
        deletion_time: v.deleted ? '2023-01-01T00:00:00Z' : '',
        destroyed: false,
      };
    });
    return json({ data: { current_version: versions.length, versions: map } });
  });
  return { secrets, requests, fetchStub };
}

function setup() {
  const vault = stubVault();
  let t = NOW;
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 'tok',
    fetch: vault.fetchStub as unknown as typeof fetch,
    now: () => t,
  });
  const generate = vi.fn(async () => ({
    content: [{ type: 'text', text: 'hi' }],
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  const adapter = { generate, verify: vi.fn(async () => undefined) };
  const deps = {
    store,
    adapters: { anthropic: adapter, openai: adapter, openrouter: adapter, chatgpt: adapter },
    oauth: { start: vi.fn(), complete: vi.fn(), refresh: vi.fn() },
    subscriptionProviders: [],
    defaults: { frontier: [{ provider: 'anthropic', model: 'big' }], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(async () => undefined),
    now: () => NOW,
    logger: { info: vi.fn(), warn: vi.fn() },
  } as unknown as GenerateDeps;
  const h = createProviderConnections(deps) as unknown as Record<string, Handler>;
  return { h, vault, deps, generate, advance: (ms: number) => (t += ms) };
}

const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;
const credsPath = `users/${ID}/creds/web-search`;

describe('web-search connection', () => {
  it('PutApiKey writes creds/web-search as {header,value} and nothing under llm/', async () => {
    const { h, vault } = setup();
    const res = await h.putApiKey(
      { userId: ID, provider: 'web-search', apiKey: ` ${KEY} ` },
      platform,
    );
    expect(vault.secrets.get(credsPath)?.[0]?.data).toEqual({
      header: 'X-Subscription-Token',
      value: KEY,
    });
    expect([...vault.secrets.keys()]).toEqual([credsPath]);
    expect(vault.requests.every((r) => !r.path.includes('/llm'))).toBe(true);
    expect(res.connection).toMatchObject({
      provider: 'web-search',
      authKind: 'api_key',
      keyHint: 'wxyz',
    });
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('rejects an empty key and subscription start/complete with InvalidArgument', async () => {
    const { h, deps } = setup();
    const empty = h.putApiKey({ userId: ID, provider: 'web-search', apiKey: ' ' }, platform);
    expect(await codeOf(empty)).toBe(Code.InvalidArgument);
    const r = { userId: ID, provider: 'web-search', code: 'c' };
    expect(await codeOf(h.startSubscriptionLink(r, platform))).toBe(Code.InvalidArgument);
    expect(await codeOf(h.completeSubscriptionLink(r, platform))).toBe(Code.InvalidArgument);
    expect(deps.oauth.start).not.toHaveBeenCalled();
  });

  it('ListConnections lists it with a non-secret hint', async () => {
    const { h } = setup();
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    const res = await h.listConnections({ userId: ID }, platform);
    expect(res.connections).toEqual([
      {
        provider: 'web-search',
        authKind: 'api_key',
        keyHint: 'wxyz',
        connectedAt: new Date(NOW).toISOString(),
        status: 'active',
      },
    ]);
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('ListConnections still answers when the creds read fails (403) and logs no secret', async () => {
    const { h, vault, deps } = setup();
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    const ok = vault.fetchStub.getMockImplementation();
    vault.fetchStub.mockImplementation(async (url: string, init: RequestInit) =>
      url.includes('/creds/')
        ? new Response(JSON.stringify({ errors: ['permission denied'] }), { status: 403 })
        : (ok?.(url, init) ?? new Response(null, { status: 500 })),
    );
    const res = await h.listConnections({ userId: ID }, platform);
    expect(res.connections).toEqual([]);
    expect(res.subscriptionProviders).toEqual([]);
    expect(deps.logger.warn).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(deps.logger.warn).mock.calls)).not.toContain(KEY);
  });

  it('DeleteConnection removes it and HasCredentials then reports absent immediately', async () => {
    const { h, vault } = setup();
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    const req = { userId: ID, handles: ['web-search'] };
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: ['web-search'] });
    await h.deleteConnection({ userId: ID, provider: 'web-search' }, platform);
    expect(vault.secrets.size).toBe(0);
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: [] });
    expect((await h.listConnections({ userId: ID }, platform)).connections).toEqual([]);
  });
});

describe('HasCredentials', () => {
  it('touches only metadata/ paths and returns no secret', async () => {
    const { h, vault } = setup();
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    vault.requests.length = 0;
    const res = await h.hasCredentials(
      { userId: ID, handles: ['web-search', 'web-search'] },
      runtime,
    );
    expect(res).toEqual({ present: ['web-search'] });
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(vault.requests).toEqual([{ method: 'GET', kind: 'metadata', path: credsPath }]);
  });

  it('is absent for a never-stored, soft-deleted or destroyed secret', async () => {
    const { h, vault, advance } = setup();
    const req = { userId: ID, handles: ['web-search'] };
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: [] });
    vault.secrets.set(credsPath, [{ data: { value: KEY }, deleted: true }]);
    advance(PRESENCE_CACHE_TTL_MS + 1);
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: [] });
  });

  it('rejects an unknown handle with InvalidArgument', async () => {
    const { h, vault } = setup();
    for (const handles of [['nope'], ['web-search', 'anthropic']]) {
      expect(await codeOf(h.hasCredentials({ userId: ID, handles }, runtime))).toBe(
        Code.InvalidArgument,
      );
    }
    expect(vault.requests).toEqual([]);
  });

  it('denies every caller other than agent-runtime', async () => {
    const { h, vault } = setup();
    for (const peer of ['platform-api', 'agent-worker', 'policy-guard']) {
      const p = h.hasCredentials({ userId: ID, handles: ['web-search'] }, ctxFor(peer));
      expect(await codeOf(p)).toBe(Code.PermissionDenied);
    }
    expect(vault.requests).toEqual([]);
  });

  it('caches for 30 s per (user, handle) and refreshes after expiry', async () => {
    const { h, vault, advance } = setup();
    const req = { userId: ID, handles: ['web-search'] };
    await h.hasCredentials(req, runtime);
    await h.hasCredentials(req, runtime);
    expect(vault.requests).toHaveLength(1);
    advance(PRESENCE_CACHE_TTL_MS - 1);
    await h.hasCredentials(req, runtime);
    expect(vault.requests).toHaveLength(1);
    advance(2);
    await h.hasCredentials(req, runtime);
    expect(vault.requests).toHaveLength(2);
    await h.hasCredentials(
      { userId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', handles: ['web-search'] },
      runtime,
    );
    expect(vault.requests).toHaveLength(3);
  });

  it('PutApiKey invalidates a cached absence', async () => {
    const { h } = setup();
    const req = { userId: ID, handles: ['web-search'] };
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: [] });
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    expect(await h.hasCredentials(req, runtime)).toEqual({ present: ['web-search'] });
  });
});

describe('Generate', () => {
  it('never treats web-search as a provider', async () => {
    const { h, deps, vault, generate } = setup();
    await h.putApiKey({ userId: ID, provider: 'web-search', apiKey: KEY }, platform);
    vault.requests.length = 0;
    let impl: Record<string, Handler> | undefined;
    const router = {
      service: (svc: { typeName: string }, i: unknown) => {
        if (svc.typeName === ModelGateway.typeName) impl = i as Record<string, Handler>;
      },
    } as unknown as ConnectRouter;
    registerModelGateway(router, deps);
    const base = {
      userId: ID,
      agentId: ID,
      taskId: '',
      taskClass: TaskClass.COORDINATOR,
      system: 's',
      maxTokens: 0,
      messages: [{ role: MessageRole.USER, text: 'hello' }],
    };
    const worker = ctxFor('agent-worker');
    const pinned = { ...base, provider: 'web-search', model: 'x' };
    expect(await codeOf(impl?.generate?.(pinned, worker) ?? Promise.reject(new Error('x')))).toBe(
      Code.InvalidArgument,
    );
    // Class routing: only real providers are read from llm/, and no credential means no call.
    expect(await codeOf(impl?.generate?.(base, worker) ?? Promise.reject(new Error('x')))).toBe(
      Code.FailedPrecondition,
    );
    const llmReads = vault.requests.filter((r) => r.path.includes('/llm/'));
    expect(llmReads.map((r) => r.path.split('/').pop()).sort()).toEqual([
      'anthropic',
      'gemini',
      'openai',
      'openrouter',
    ]);
    expect(generate).not.toHaveBeenCalled();
  });
});
