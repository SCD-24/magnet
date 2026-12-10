import { Code } from '@connectrpc/connect';
import type { JudgeRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { loadConnections } from './connected.js';
import type { GenerateDeps } from './deps.js';
import {
  ID,
  KEY,
  NOW,
  apiKey,
  errOf,
  httpErr,
  okReply,
  req,
  setup,
  sub,
} from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import { createIntentJudge } from './intent-judge.js';
import { NEGATIVE_CACHE_TTL_MS, createCredentialStore } from './vault.js';
import type { AuthMode } from './vault-document.js';

type Mode = 'normal' | 'down' | 'route-404';

/** A real credential store over an in-memory fake Vault KV v2 that can be switched off. */
function fakeVault(initial: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(initial));
  let mode: Mode = 'normal';
  let t = 0;
  const reads = vi.fn();
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (mode === 'down') return new Response('{}', { status: 503 });
    if (mode === 'route-404') {
      return new Response(JSON.stringify({ errors: ['no handler for route'] }), { status: 404 });
    }
    const provider = url.split('/').pop() ?? '';
    if (init.method === 'GET') {
      reads(provider);
      const hit = data.get(provider);
      return hit === undefined
        ? new Response(JSON.stringify({ errors: [] }), { status: 404 })
        : new Response(JSON.stringify({ data: { data: hit, metadata: { version: 1 } } }), {
            status: 200,
          });
    }
    if (init.method === 'POST') {
      data.set(provider, (JSON.parse(init.body as string) as { data: unknown }).data);
    } else data.delete(provider);
    return new Response(null, { status: 204 });
  });
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 't',
    fetch: fetchMock as unknown as typeof fetch,
    now: () => t,
  });
  return {
    store,
    reads,
    /** Write straight to Vault, bypassing this replica's cache (as another replica would). */
    setOutOfBand: (provider: string, value: unknown) => void data.set(provider, value),
    setMode: (m: Mode) => void (mode = m),
    advance: (ms: number) => void (t += ms),
  };
}

const logger = { info: vi.fn(), warn: vi.fn() };

describe('Generate with a negative credential cache', () => {
  const onlyAnthropic = { anthropic: apiKey() };
  const run = (vault: ReturnType<typeof fakeVault>) =>
    setup(
      vi.fn(async () => okReply),
      {},
      undefined,
      vault.store,
    );
  const keyAuth = { kind: 'api_key', apiKey: KEY };
  const subAuth = { kind: 'oauth', accessToken: 'at-old', accountId: 'acc' };

  it('makes no Vault read for an unconnected provider within NEGATIVE_CACHE_TTL_MS', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler, adapters } = run(vault);
    await handler(req());
    expect(vault.reads).toHaveBeenCalledTimes(4);
    vault.advance(NEGATIVE_CACHE_TTL_MS - 1);
    expect((await handler(req())).provider).toBe('anthropic');
    expect(vault.reads).toHaveBeenCalledTimes(4);
    vault.advance(2);
    await handler(req());
    expect(vault.reads.mock.calls).toEqual([
      ['anthropic'],
      ['openai'],
      ['openrouter'],
      ['gemini'],
      ['openai'],
      ['openrouter'],
      ['gemini'],
    ]);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(3);
  });

  it.each(['down', 'route-404'] as const)(
    'fails Unavailable when Vault is %s once the cached misses expire',
    async (mode) => {
      const vault = fakeVault(onlyAnthropic);
      const { handler } = run(vault);
      await handler(req());
      vault.setMode(mode);
      vault.advance(NEGATIVE_CACHE_TTL_MS + 1);
      const err = await errOf(handler(req()));
      expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'vault unavailable']);
    },
  );

  it('keeps serving from cache while Vault is down when every provider credential is cached', async () => {
    const vault = fakeVault();
    const { handler, adapters } = run(vault);
    await vault.store.put(ID, 'anthropic', apiKey());
    await vault.store.put(ID, 'openai', apiKey('sk-openai'));
    await vault.store.put(ID, 'openrouter', apiKey('sk-or'));
    await vault.store.put(ID, 'gemini', apiKey('sk-gem'));
    vault.setMode('down');
    expect((await handler(req())).provider).toBe('anthropic');
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
  });

  it('sees a subscription written out of band (not through this store) once the cached miss expires', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler } = run(vault);
    await handler(req());
    vault.setOutOfBand('openai', sub({ status: 'needs_reauth' }));
    const pinned = req({ provider: 'openai', model: 'gpt-5' });
    expect((await errOf(handler(pinned))).rawMessage).toBe('provider_not_connected');
    vault.advance(NEGATIVE_CACHE_TTL_MS + 1);
    const err = await errOf(handler(pinned));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
  });

  it('sees a connect, sign-in, auth-mode change and disconnect on the next call', async () => {
    const vault = fakeVault();
    const { handler, adapters } = run(vault);
    const authOfLastCall = () => adapters.anthropic.generate.mock.lastCall?.[0];
    expect((await errOf(handler(req()))).rawMessage).toBe('provider_not_connected');
    await vault.store.put(ID, 'anthropic', apiKey(KEY));
    await handler(req());
    expect(authOfLastCall()).toEqual(keyAuth);
    await vault.store.put(ID, 'anthropic', sub());
    await vault.store.setAuthMode(ID, 'anthropic', 'subscription');
    await handler(req());
    expect(authOfLastCall()).toEqual(subAuth);
    await vault.store.delete(ID, 'anthropic');
    expect((await errOf(handler(req()))).rawMessage).toBe('provider_not_connected');
    await vault.store.put(ID, 'anthropic', sub());
    await handler(req());
    expect(authOfLastCall()).toEqual(subAuth);
  });
});

describe('intent judge with a negative credential cache', () => {
  const judgeOver = (vault: ReturnType<typeof fakeVault>) => {
    const adapter = () => ({ generate: vi.fn(async () => okReply), verify: vi.fn() });
    const adapters = { anthropic: adapter(), openai: adapter(), openrouter: adapter() };
    const deps = {
      store: vault.store,
      adapters,
      subscriptionProviders: [],
      defaults: { frontier: [], cheap: [{ provider: 'openai', model: 'small' }] },
      allowlist: new Set<string>(),
      sleep: vi.fn(async () => undefined),
      logger,
    } as unknown as GenerateDeps;
    return { judge: createIntentJudge(deps), adapters };
  };
  const judgeReq = {
    ...{ userId: ID, taskId: ID, agentId: ID, toolRef: 'mail.send@1', taint: [] },
    ...{ actionSummary: 'a', destination: 'd', justification: 'j' },
    ...{ taskGoal: 'g', taskGoalTrusted: true, originalUserRequest: '', agentHandle: '' },
  } as unknown as JudgeRequest;

  it('makes no Vault read for unconnected providers and sees a connect and disconnect at once', async () => {
    const vault = fakeVault();
    const { judge, adapters } = judgeOver(vault);
    expect((await errOf(judge(judgeReq))).rawMessage).toBe('no_model_connected');
    expect((await errOf(judge(judgeReq))).rawMessage).toBe('no_model_connected');
    expect(vault.reads).toHaveBeenCalledTimes(4);
    await vault.store.put(ID, 'openai', apiKey('sk-openai'));
    await judge(judgeReq);
    expect(adapters.openai.generate).toHaveBeenCalledTimes(1);
    await vault.store.delete(ID, 'openai');
    expect((await errOf(judge(judgeReq))).rawMessage).toBe('no_model_connected');
    expect(adapters.openai.generate).toHaveBeenCalledTimes(1);
  });
});

describe('loadConnections with a cached miss', () => {
  const load = (vault: ReturnType<typeof fakeVault>, allowCachedMiss: boolean) =>
    loadConnections({ store: vault.store, logger, subscriptionProviders: [] }, ID, undefined, {
      allowCachedMiss,
    });

  it('serves a not-connected miss from cache only when the caller opts in, for NEGATIVE_CACHE_TTL_MS', async () => {
    const vault = fakeVault({ anthropic: apiKey() });
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(4);
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(4);
    vault.advance(NEGATIVE_CACHE_TTL_MS + 1);
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(7);
  });

  it('re-reads misses by default so an outage rejects with Unavailable', async () => {
    const vault = fakeVault({ anthropic: apiKey() });
    await load(vault, true);
    vault.setMode('down');
    expect((await load(vault, true)).has('anthropic')).toBe(true);
    await expect(load(vault, false)).rejects.toMatchObject({ code: Code.Unavailable });
  });
});

describe('Generate credential selection (anthropic)', () => {
  const doc = (authMode: AuthMode, s = sub()): Record<string, Stored> => ({
    [`${ID}/anthropic`]: { apiKey: apiKey(), subscription: s, authMode },
  });
  const keyAuth = { kind: 'api_key', apiKey: KEY };
  const subAuth = { kind: 'oauth', accessToken: 'at-old', accountId: 'acc' };
  const pinned = req({ provider: 'anthropic', model: 'big' });
  it.each([
    ['mode api_key: the key', doc('api_key'), ['anthropic'], keyAuth],
    ['mode subscription: the subscription', doc('subscription'), ['anthropic'], subAuth],
    [
      'needs_reauth: the key',
      doc('subscription', sub({ status: 'needs_reauth' })),
      ['anthropic'],
      keyAuth,
    ],
    ['flag off: the key, unrefreshed', doc('subscription', sub({ expiresAt: NOW })), [], keyAuth],
  ] as const)('uses %s', async (_n, creds, subs, auth) => {
    const { handler, adapters, oauth } = setup(
      vi.fn(async () => okReply),
      creds,
      undefined,
      undefined,
      subs,
    );
    await handler(pinned);
    expect(adapters.anthropic.generate).toHaveBeenCalledWith(auth, expect.anything());
    expect(oauth.refresh).not.toHaveBeenCalled();
  });
  it.each([
    [
      'flag off, no key',
      { [`${ID}/anthropic`]: sub({ expiresAt: NOW }) },
      [],
      'provider_not_connected',
    ],
    [
      'mode api_key, no key',
      { [`${ID}/anthropic`]: { subscription: sub(), authMode: 'api_key' } },
      ['anthropic'],
      'provider_not_connected',
    ],
  ] as const)('fails (%s) with no refresh or provider call', async (_n, creds, subs, reason) => {
    const { handler, adapters, oauth } = setup(vi.fn(), creds, undefined, undefined, subs);
    for (const r of [req(), pinned]) expect((await errOf(handler(r))).rawMessage).toBe(reason);
    expect([oauth.refresh, adapters.anthropic.generate].map((f) => f.mock.calls)).toEqual([[], []]);
  });
  it('a 401 on the key only invalidates the cache, never refreshing a stored subscription', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, store, oauth } = setup(generate, doc('api_key'));
    await handler(pinned);
    expect(store.invalidate).toHaveBeenCalledWith(ID, 'anthropic');
    expect(oauth.refresh).not.toHaveBeenCalled();
  });
});
