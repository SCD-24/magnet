import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import { createProviderConnections } from './connections.js';
import type { GenerateDeps } from './deps.js';
import type { Credential } from './vault.js';
import { AuthModeUnavailableError } from './vault-cas.js';
import type { AuthMode, ConnectionDocument } from './vault-document.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const NOW = 1_700_000_000_000;
const KEY = 'sk-test-abcd1234';

const ctxFor = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(peer)) }) as HandlerContext;
const platform = ctxFor('platform-api');
const httpErr = (status: number): Error => Object.assign(new Error('x'), { status });

const apiKeyCred: Credential = { kind: 'api_key', apiKey: KEY, keyHint: '1234', connectedAt: NOW };
const subCred: Credential = {
  kind: 'subscription',
  accessToken: 'at-secret',
  refreshToken: 'rt-secret',
  expiresAt: 1,
  label: 'me@example.com',
  connectedAt: NOW,
  status: 'active',
};

function setup(
  creds: Record<string, Credential> = {},
  docs: Record<string, ConnectionDocument> = {},
  subscriptionProviders: string[] = ['anthropic'],
  typesafeFetch?: typeof fetch,
) {
  const map = new Map(Object.entries(creds));
  const docMap = new Map(Object.entries(docs));
  const store = {
    get: vi.fn(async (u: string, p: string) => map.get(`${u}/${p}`)),
    put: vi.fn(async (u: string, p: string, c: Credential) => void map.set(`${u}/${p}`, c)),
    delete: vi.fn(async () => undefined),
    invalidate: vi.fn(),
    getHandleInfo: vi.fn(async () => undefined),
    getConnection: vi.fn(async (u: string, p: string) => docMap.get(`${u}/${p}`)),
    setAuthMode: vi.fn(async (u: string, p: string, authMode: AuthMode) => {
      const doc = docMap.get(`${u}/${p}`);
      if (doc === undefined) throw new AuthModeUnavailableError('connection not found');
      const part = authMode === 'api_key' ? doc.apiKey : doc.subscription;
      if (part === undefined) throw new AuthModeUnavailableError('credential for mode not stored');
      doc.authMode = authMode;
    }),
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
    subscriptionProviders,
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(),
    now: () => NOW,
    logger,
  } as unknown as GenerateDeps;
  const h = createProviderConnections(deps, { fetch: typesafeFetch }) as unknown as Loose;
  return { h, store, adapters, oauth, logger, docMap };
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
  | 'deleteConnection'
  | 'setAuthMode',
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
      h.setAuthMode({ ...r, authMode: 'api_key' }, ctx),
    ];
    for (const c of calls) expect(await codeOf(Promise.resolve(c))).toBe(Code.PermissionDenied);
    expect(store.getConnection).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
    expect(store.setAuthMode).not.toHaveBeenCalled();
    expect(oauth.start).not.toHaveBeenCalled();
  });

  it('validates user_id and provider', async () => {
    const { h } = setup();
    const bad = [
      h.listConnections({ userId: 'nope' }, platform),
      h.putApiKey({ userId: ID, provider: 'bogus', apiKey: KEY }, platform),
      h.deleteConnection({ userId: 'x', provider: 'openai' }, platform),
      h.setAuthMode({ userId: 'x', provider: 'openai', authMode: 'api_key' }, platform),
      h.setAuthMode({ userId: ID, provider: 'bogus', authMode: 'api_key' }, platform),
      h.setAuthMode({ userId: ID, provider: 'openai', authMode: 'other' }, platform),
      h.setAuthMode({ userId: ID, provider: 'openai', authMode: '' }, platform),
    ];
    for (const c of bad) expect(await codeOf(Promise.resolve(c))).toBe(Code.InvalidArgument);
  });

  it('lists non-secret connections and the configured subscription providers', async () => {
    const { h } = setup(
      { [`${ID}/openai`]: apiKeyCred },
      { [`${ID}/openai`]: { apiKey: apiKeyCred as never, authMode: 'api_key' } },
    );
    const res = await h.listConnections({ userId: ID }, platform);
    expect(res.connections).toEqual([
      {
        provider: 'openai',
        authKind: 'api_key',
        keyHint: '1234',
        connectedAt: new Date(NOW).toISOString(),
        status: 'active',
        hasApiKey: true,
        hasSubscription: false,
        authMode: 'api_key',
      },
    ]);
    expect(res.subscriptionProviders).toEqual(['anthropic']);
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('lets only the status listing accept a cached not-connected miss', async () => {
    const { h, store } = setup();
    await h.listConnections({ userId: ID }, platform);
    expect(store.getConnection).toHaveBeenCalledTimes(5);
    for (const call of store.getConnection.mock.calls) {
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

  it('typesafe: put verifies with GET /v1/models, stores the key; delete and list accept it', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    const { h, store } = setup({}, {}, ['anthropic'], fetchMock as unknown as typeof fetch);
    const res = await h.putApiKey(
      { userId: ID, provider: 'typesafe', apiKey: ` ${KEY} ` },
      platform,
    );
    expect(fetchMock).toHaveBeenCalledWith('https://api.typesafe.ai/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${KEY}` },
      signal: expect.any(AbortSignal),
    });
    expect(store.put).toHaveBeenCalledWith(ID, 'typesafe', apiKeyCred);
    expect(res.connection).toMatchObject({ provider: 'typesafe', keyHint: '1234' });
    await h.deleteConnection({ userId: ID, provider: 'typesafe' }, platform);
    expect(store.delete).toHaveBeenCalledWith(ID, 'typesafe');
    const doc: ConnectionDocument = { apiKey: apiKeyCred as never, authMode: 'api_key' };
    store.getConnection.mockImplementation(async (_u: string, p: string) =>
      p === 'typesafe' ? doc : undefined,
    );
    const list = await h.listConnections({ userId: ID }, platform);
    expect(list.connections).toMatchObject([{ provider: 'typesafe', keyHint: '1234' }]);
    expect(JSON.stringify(list)).not.toContain(KEY);
  });

  it('typesafe: a rejected key is invalid_api_key and an outage is unavailable; nothing stored', async () => {
    const rejected = vi.fn(async () => new Response('{}', { status: 401 }));
    const a = setup({}, {}, ['anthropic'], rejected as unknown as typeof fetch);
    const req = { userId: ID, provider: 'typesafe', apiKey: KEY };
    expect(await codeOf(a.h.putApiKey(req, platform))).toBe(Code.InvalidArgument);
    const down = vi.fn(async () => Promise.reject(new Error('econnrefused')));
    const b = setup({}, {}, ['anthropic'], down as unknown as typeof fetch);
    expect(await codeOf(b.h.putApiKey(req, platform))).toBe(Code.Unavailable);
    expect(a.store.put).not.toHaveBeenCalled();
    expect(b.store.put).not.toHaveBeenCalled();
  });

  it('typesafe is not a provider for subscription links or auth mode', async () => {
    const { h } = setup();
    const r = { userId: ID, provider: 'typesafe', authMode: 'api_key', code: 'c' };
    expect(await codeOf(h.startSubscriptionLink(r, platform))).toBe(Code.InvalidArgument);
    expect(await codeOf(h.setAuthMode(r, platform))).toBe(Code.InvalidArgument);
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

  it('lists has_api_key, has_subscription and auth_mode for key-only, subscription-only and both', async () => {
    const key = apiKeyCred as never;
    const sub = subCred as never;
    const { h } = setup(
      { [`${ID}/openai`]: apiKeyCred, [`${ID}/anthropic`]: subCred, [`${ID}/openrouter`]: subCred },
      {
        [`${ID}/openai`]: { apiKey: key, authMode: 'api_key' },
        [`${ID}/anthropic`]: { subscription: sub, authMode: 'subscription' },
        [`${ID}/openrouter`]: { apiKey: key, subscription: sub, authMode: 'subscription' },
      },
    );
    const res = await h.listConnections({ userId: ID }, platform);
    const rows = Object.fromEntries(
      (res.connections as Record<string, unknown>[]).map((c) => [
        c.provider,
        [c.hasApiKey, c.hasSubscription, c.authMode],
      ]),
    );
    expect(rows).toEqual({
      openai: [true, false, 'api_key'],
      anthropic: [false, true, 'subscription'],
      openrouter: [true, true, 'subscription'],
    });
    expect(JSON.stringify(res)).not.toMatch(/secret|sk-test/);
  });

  describe('rows show the stored part for the mode, never the fallback credential', () => {
    const key = apiKeyCred as never;
    const reauth = { ...subCred, status: 'needs_reauth' } as never;
    const rowsOf = async (docs: Record<string, ConnectionDocument>, flag: string[]) => {
      const res = await setup({}, docs, flag).h.listConnections({ userId: ID }, platform);
      return res.connections as Record<string, unknown>[];
    };
    const at = new Date(NOW).toISOString();
    const keyRow = { authKind: 'api_key', keyHint: '1234', connectedAt: at, status: 'active' };

    it('mode subscription with a needs_reauth subscription and a key: the subscription', async () => {
      const doc = { apiKey: key, subscription: reauth, authMode: 'subscription' as const };
      expect(await rowsOf({ [`${ID}/anthropic`]: doc }, ['anthropic'])).toEqual([
        {
          provider: 'anthropic',
          authKind: 'subscription',
          keyHint: 'me@example.com',
          connectedAt: at,
          status: 'needs_reauth',
          hasApiKey: true,
          hasSubscription: true,
          authMode: 'subscription',
        },
      ]);
    });

    it('flag off: hides the anthropic subscription, showing the key or no row', async () => {
      const sub = subCred as never;
      const docs: Record<string, ConnectionDocument> = {
        [`${ID}/anthropic`]: { apiKey: key, subscription: sub, authMode: 'subscription' },
        [`${ID}/openai`]: { subscription: sub, authMode: 'subscription' },
      };
      const rows = await rowsOf(docs, []);
      expect(rows.map((r) => [r.provider, r.authKind, r.hasSubscription])).toEqual([
        ['anthropic', 'api_key', false],
        ['openai', 'subscription', true],
      ]);
      expect(rows[0]).toEqual({
        provider: 'anthropic',
        ...keyRow,
        hasApiKey: true,
        hasSubscription: false,
        authMode: 'api_key',
      });
      const subOnly = { subscription: sub, authMode: 'subscription' as const };
      expect(await rowsOf({ [`${ID}/anthropic`]: subOnly }, [])).toEqual([]);
    });
  });

  describe('SetAuthMode', () => {
    const key = apiKeyCred as never;
    const sub = subCred as never;
    const both = { apiKey: key, subscription: sub, authMode: 'api_key' as const };

    it('changes the mode when that credential is stored', async () => {
      const { h, store, docMap } = setup({}, { [`${ID}/anthropic`]: { ...both } });
      await h.setAuthMode(
        { userId: ID, provider: 'anthropic', authMode: 'subscription' },
        platform,
      );
      expect(store.setAuthMode).toHaveBeenCalledWith(ID, 'anthropic', 'subscription');
      expect(docMap.get(`${ID}/anthropic`)?.authMode).toBe('subscription');
    });

    it('refuses a mode with no stored credential or no connection', async () => {
      const { h } = setup({}, { [`${ID}/openai`]: { apiKey: key, authMode: 'api_key' } });
      const noPart = h.setAuthMode(
        { userId: ID, provider: 'openai', authMode: 'subscription' },
        platform,
      );
      expect(await codeOf(Promise.resolve(noPart))).toBe(Code.FailedPrecondition);
      const noDoc = h.setAuthMode(
        { userId: ID, provider: 'openrouter', authMode: 'api_key' },
        platform,
      );
      expect(await codeOf(Promise.resolve(noDoc))).toBe(Code.FailedPrecondition);
    });

    it('refuses anthropic subscription with the flag off, without writing', async () => {
      const { h, store } = setup({}, { [`${ID}/anthropic`]: { ...both } }, []);
      const p = h.setAuthMode(
        { userId: ID, provider: 'anthropic', authMode: 'subscription' },
        platform,
      );
      expect(await codeOf(Promise.resolve(p))).toBe(Code.FailedPrecondition);
      expect(store.setAuthMode).not.toHaveBeenCalled();
    });
  });
});
