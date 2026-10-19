import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createProviderConnections } from './connections.js';
import type { GenerateDeps } from './deps.js';
import type { Credential } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const NOW = 1_700_000_000_000;
const KEY = 'sk-test-abcd1234';

const ctxFor = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(peer)) }) as HandlerContext;
const platform = ctxFor('platform-api');
const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });

function setup(creds: Record<string, Credential> = {}) {
  const map = new Map(Object.entries(creds));
  const store = {
    get: vi.fn(async (u: string, p: string) => map.get(`${u}/${p}`)),
    put: vi.fn(async (u: string, p: string, c: Credential) => void map.set(`${u}/${p}`, c)),
    delete: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    getHandleInfo: vi.fn(async () => undefined),
  };
  const adapter = () => ({ generate: vi.fn(), verify: vi.fn(async () => undefined) });
  const adapters = {
    anthropic: adapter(),
    openai: adapter(),
    openrouter: adapter(),
    chatgpt: adapter(),
  };
  const sub: Credential = {
    kind: 'subscription',
    accessToken: 'at-secret',
    refreshToken: 'rt-secret',
    expiresAt: 1,
    label: 'me@example.com',
    connectedAt: NOW,
    status: 'active',
  };
  const oauth = {
    start: vi.fn(async () => 'https://auth.example/authorize'),
    complete: vi.fn(async () => sub),
    refresh: vi.fn(),
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const deps = {
    store,
    adapters,
    oauth,
    subscriptionProviders: ['anthropic'],
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(),
    now: () => NOW,
    logger,
  } as unknown as GenerateDeps;
  const h = createProviderConnections(deps) as unknown as Loose;
  return { h, store, adapters, oauth, logger };
}

interface Res {
  connections: unknown[];
  subscriptionProviders: string[];
  connection?: Record<string, unknown>;
  authorizeUrl: string;
}
type Loose = Record<
  | 'listConnections'
  | 'putApiKey'
  | 'startSubscriptionLink'
  | 'completeSubscriptionLink'
  | 'deleteConnection',
  (req: object, ctx: HandlerContext) => Promise<Res>
>;

const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

describe('ProviderConnections', () => {
  it('denies every RPC to a non-platform-api peer', async () => {
    const { h, store, oauth } = setup();
    const ctx = ctxFor('agent-runtime');
    const r = { userId: ID, provider: 'anthropic', apiKey: KEY, code: 'c' };
    const calls = [
      h.listConnections(r, ctx),
      h.putApiKey(r, ctx),
      h.startSubscriptionLink(r, ctx),
      h.completeSubscriptionLink(r, ctx),
      h.deleteConnection(r, ctx),
    ];
    for (const c of calls) expect(await codeOf(Promise.resolve(c))).toBe(Code.PermissionDenied);
    expect(store.get).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
    expect(oauth.start).not.toHaveBeenCalled();
  });

  it('validates user_id and provider', async () => {
    const { h } = setup();
    const bad = [
      h.listConnections({ userId: 'nope' }, platform),
      h.putApiKey({ userId: ID, provider: 'bogus', apiKey: KEY }, platform),
      h.deleteConnection({ userId: 'x', provider: 'openai' }, platform),
    ];
    for (const c of bad) expect(await codeOf(Promise.resolve(c))).toBe(Code.InvalidArgument);
  });

  it('lists non-secret connections and the configured subscription providers', async () => {
    const { h } = setup({
      [`${ID}/openai`]: { kind: 'api_key', apiKey: KEY, keyHint: '1234', connectedAt: NOW },
    });
    const res = await h.listConnections({ userId: ID }, platform);
    expect(res.connections).toEqual([
      {
        provider: 'openai',
        authKind: 'api_key',
        keyHint: '1234',
        connectedAt: new Date(NOW).toISOString(),
        status: 'active',
      },
    ]);
    expect(res.subscriptionProviders).toEqual(['anthropic']);
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('lets only the status listing accept a cached not-connected miss', async () => {
    const { h, store } = setup();
    await h.listConnections({ userId: ID }, platform);
    expect(store.get).toHaveBeenCalledTimes(3);
    for (const call of store.get.mock.calls) {
      expect((call as unknown[])[2]).toEqual({ allowCachedMiss: true });
    }
  });

  it('PutApiKey verifies, stores a trimmed key with a 4-char hint, invalidates the cache', async () => {
    const { h, store, adapters } = setup();
    const res = await h.putApiKey(
      { userId: ID, provider: 'openai', apiKey: `  ${KEY} ` },
      platform,
    );
    expect(adapters.openai.verify).toHaveBeenCalledWith({ kind: 'api_key', apiKey: KEY });
    expect(store.put).toHaveBeenCalledWith(ID, 'openai', {
      kind: 'api_key',
      apiKey: KEY,
      keyHint: '1234',
      connectedAt: NOW,
    });
    expect(store.invalidate).toHaveBeenCalledWith(ID, 'openai');
    expect(res.connection?.keyHint).toBe('1234');
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('PutApiKey rejects an empty key and a key the provider rejects', async () => {
    const { h, store, adapters } = setup();
    const empty = h.putApiKey({ userId: ID, provider: 'openai', apiKey: '   ' }, platform);
    expect(await codeOf(Promise.resolve(empty))).toBe(Code.InvalidArgument);
    adapters.openai.verify.mockRejectedValue(httpErr(401));
    const bad = h.putApiKey({ userId: ID, provider: 'openai', apiKey: KEY }, platform);
    const err = ConnectError.from(await Promise.resolve(bad).catch((e: unknown) => e));
    expect([err.code, err.rawMessage]).toEqual([Code.InvalidArgument, 'invalid_api_key']);
    expect(store.put).not.toHaveBeenCalled();
  });

  it('PutApiKey maps transport and 5xx verify failures to Unavailable', async () => {
    const { h, adapters } = setup();
    for (const cause of [new TypeError('fetch failed'), httpErr(503)]) {
      adapters.anthropic.verify.mockRejectedValueOnce(cause);
      const p = h.putApiKey({ userId: ID, provider: 'anthropic', apiKey: KEY }, platform);
      expect(await codeOf(Promise.resolve(p))).toBe(Code.Unavailable);
    }
  });

  it('delegates subscription start/complete and never returns tokens', async () => {
    const { h, oauth } = setup();
    const start = await h.startSubscriptionLink({ userId: ID, provider: 'anthropic' }, platform);
    expect(start.authorizeUrl).toBe('https://auth.example/authorize');
    const done = await h.completeSubscriptionLink(
      { userId: ID, provider: 'anthropic', code: 'abc#st' },
      platform,
    );
    expect(oauth.complete).toHaveBeenCalledWith(ID, 'anthropic', 'abc#st');
    expect(done.connection).toMatchObject({ authKind: 'subscription', keyHint: 'me@example.com' });
    expect(JSON.stringify(done)).not.toMatch(/secret/);
  });

  it('DeleteConnection deletes and invalidates', async () => {
    const { h, store } = setup();
    await h.deleteConnection({ userId: ID, provider: 'openai' }, platform);
    expect(store.delete).toHaveBeenCalledWith(ID, 'openai');
    expect(store.invalidate).toHaveBeenCalledWith(ID, 'openai');
  });
});
