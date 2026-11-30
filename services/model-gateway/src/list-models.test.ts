import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ListModelsRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { toDoc } from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import { createListModels } from './list-models.js';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';
import type { AuthMode } from './vault-document.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = '01BX5ZZKBKACTAV9WEVGEMMVRZ';

const key: Credential = { kind: 'api_key', apiKey: 'k', keyHint: 'k', connectedAt: 1 };
const sub = (
  status: 'active' | 'needs_reauth',
  expiresAt = Number.MAX_SAFE_INTEGER,
): Credential => ({
  kind: 'subscription',
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt,
  label: 'l',
  connectedAt: 1,
  status,
});
const all = (user = ID): Record<string, Credential> => ({
  [`${user}/anthropic`]: key,
  [`${user}/openai`]: key,
  [`${user}/openrouter`]: key,
});
const reqOf = (userId = ID): ListModelsRequest => ({ userId }) as ListModelsRequest;

function deps(creds: Record<string, Stored> = all(), over: Partial<GenerateDeps> = {}) {
  const warn = vi.fn();
  const map = new Map(Object.entries(creds));
  const store = {
    getConnection: vi.fn(async (u: string, p: string) => toDoc(map.get(`${u}/${p}`))),
  };
  const d = {
    store,
    adapters: {},
    oauth: {},
    subscriptionProviders: ['anthropic'],
    defaults: {
      frontier: [{ provider: 'anthropic', model: 'big' }],
      cheap: [{ provider: 'openai', model: 'small' }],
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn },
    ...over,
  } as unknown as GenerateDeps;
  return { d, warn, store };
}

const names = (res: { models: { provider: string; model: string }[] }): string[] =>
  res.models.map((m) => `${m.provider}:${m.model}`);

describe('ListModels', () => {
  it('lists defaults first, tagged, then the allowlist in order', async () => {
    const res = await createListModels(deps().d)(reqOf());
    const noEffort = (m: object) => ({ ...m, supportsEffort: false });
    expect(res.models).toEqual(
      [
        {
          provider: 'anthropic',
          model: 'big',
          displayName: 'big',
          defaultFor: [TaskClass.COORDINATOR],
        },
        {
          provider: 'openai',
          model: 'small',
          displayName: 'small',
          defaultFor: [TaskClass.TRIAGE],
        },
        { provider: 'openai', model: 'gpt-5', displayName: 'gpt-5', defaultFor: [] },
        {
          provider: 'openrouter',
          model: 'meta/llama:free',
          displayName: 'meta/llama:free',
          defaultFor: [],
        },
      ].map(noEffort),
    );
  });

  it('removes duplicates between the allowlist and the defaults', async () => {
    const { d } = deps(all(), {
      allowlist: new Set(['anthropic:big', 'openai:small', 'openai:gpt-5']),
    });
    expect(names(await createListModels(d)(reqOf()))).toEqual([
      'anthropic:big',
      'openai:small',
      'openai:gpt-5',
    ]);
  });

  it('tags one model with both classes when it is both defaults', async () => {
    const ref = { provider: 'anthropic' as const, model: 'big' };
    const defaults = { frontier: [ref], cheap: [ref] };
    const { d } = deps(all(), { defaults, allowlist: new Set() });
    const res = await createListModels(d)(reqOf());
    expect(res.models).toEqual([
      {
        provider: 'anthropic',
        model: 'big',
        displayName: 'big',
        defaultFor: [TaskClass.COORDINATOR, TaskClass.TRIAGE],
        supportsEffort: false,
      },
    ]);
  });

  it('filters per user: only that user’s connected providers', async () => {
    const creds = { ...all(ID), [`${OTHER}/openrouter`]: key };
    const { d, store } = deps(creds);
    const handler = createListModels(d);
    expect(names(await handler(reqOf(OTHER)))).toEqual(['openrouter:meta/llama:free']);
    expect(names(await handler(reqOf(ID)))).toHaveLength(4);
    expect(new Set(store.getConnection.mock.calls.map((c) => c[0]))).toEqual(new Set([ID, OTHER]));
  });

  it('tags the first connected list entry as the class default', async () => {
    const defaults = {
      frontier: [
        { provider: 'anthropic' as const, model: 'big' },
        { provider: 'openai' as const, model: 'gpt-5' },
      ],
      cheap: [{ provider: 'openai' as const, model: 'small' }],
    };
    const { d } = deps({ [`${ID}/openai`]: key }, { defaults });
    const res = await createListModels(d)(reqOf());
    const gpt = res.models.find((m) => m.model === 'gpt-5');
    expect(gpt?.defaultFor).toEqual([TaskClass.COORDINATOR]);
  });

  it('omits a needs_reauth subscription provider', async () => {
    const { d } = deps({ [`${ID}/anthropic`]: sub('needs_reauth'), [`${ID}/openai`]: key });
    const listed = names(await createListModels(d)(reqOf()));
    expect(listed.every((n) => n.startsWith('openai'))).toBe(true);
  });

  it('returns empty when the user has no connection', async () => {
    const { d } = deps({});
    expect((await createListModels(d)(reqOf())).models).toEqual([]);
  });

  describe('with a provider catalogue', () => {
    const cm = (provider: string, model: string, extra: object = {}) => ({
      provider,
      model,
      displayName: `N ${model}`,
      ...extra,
    });
    const catalogOf = (
      per: Record<string, { models: object[]; degraded: boolean }>,
    ): GenerateDeps['catalog'] =>
      ({
        list: vi.fn(async (p: string) => per[p] ?? { models: [], degraded: false }),
        has: vi.fn(),
        priceOf: vi.fn(),
        supportsEffortOf: vi.fn(() => false),
        contextLengthOf: vi.fn(),
      }) as unknown as GenerateDeps['catalog'];

    it('lists defaults, then allowlist, then catalogue models, de-duplicated and enriched', async () => {
      const pricing = { inputPerMillion: 3, outputPerMillion: 15 };
      const catalog = catalogOf({
        anthropic: {
          models: [
            cm('anthropic', 'big', { contextLength: 200000, pricing }),
            cm('anthropic', 'x'),
          ],
          degraded: false,
        },
        openai: { models: [cm('openai', 'gpt-5'), cm('openai', 'o3')], degraded: false },
        openrouter: { models: [cm('openrouter', 'meta/llama:free')], degraded: false },
      });
      const { d } = deps(all(), { catalog });
      const res = await createListModels(d)(reqOf());
      expect(names(res)).toEqual([
        'anthropic:big',
        'openai:small',
        'openai:gpt-5',
        'openrouter:meta/llama:free',
        'anthropic:x',
        'openai:o3',
      ]);
      expect(res.degraded).toBe(false);
      expect(res.models[0]).toEqual({
        provider: 'anthropic',
        model: 'big',
        displayName: 'N big',
        defaultFor: [TaskClass.COORDINATOR],
        contextLength: 200000,
        pricing,
        supportsEffort: false,
      });
      expect(res.models[1]?.defaultFor).toEqual([TaskClass.TRIAGE]);
    });

    it('flags degraded and keeps defaults/allowlist for the failed provider', async () => {
      const catalog = catalogOf({
        openai: { models: [], degraded: true },
        openrouter: { models: [cm('openrouter', 'a/b')], degraded: false },
      });
      const { d } = deps(all(), { catalog });
      const res = await createListModels(d)(reqOf());
      expect(res.degraded).toBe(true);
      expect(names(res)).toEqual([
        'anthropic:big',
        'openai:small',
        'openai:gpt-5',
        'openrouter:meta/llama:free',
        'openrouter:a/b',
      ]);
    });

    describe('subscription token freshness', () => {
      const fresh = { ...sub('active'), accessToken: 'fresh' } as Credential;
      const listed = { models: [cm('anthropic', 'claude-x')], degraded: false };
      const run = (
        cred: Credential,
        list: ReturnType<typeof vi.fn>,
        refresh: ReturnType<typeof vi.fn>,
      ) => {
        const catalog = {
          list,
          has: vi.fn(),
          priceOf: vi.fn(),
          supportsEffortOf: vi.fn(() => false),
          contextLengthOf: vi.fn(),
        } as unknown as GenerateDeps['catalog'];
        const over = {
          catalog,
          oauth: { refresh },
          now: () => 1_000,
        } as unknown as Partial<GenerateDeps>;
        return createListModels(deps({ [`${ID}/anthropic`]: cred }, over).d)(reqOf());
      };

      it('refreshes an expired subscription token before the catalogue fetch', async () => {
        const list = vi.fn(async () => listed);
        const refresh = vi.fn(async () => fresh);
        const res = await run(sub('active', 1), list, refresh);
        expect(refresh).toHaveBeenCalledWith(ID, 'anthropic');
        expect(list.mock.calls).toEqual([['anthropic', fresh]]);
        expect(names(res)).toContain('anthropic:claude-x');
      });

      it('refreshes once and retries once when the catalogue answers 401', async () => {
        const unauthorized = { models: [], degraded: true, unauthorized: true };
        const list = vi.fn().mockResolvedValueOnce(unauthorized).mockResolvedValue(listed);
        const refresh = vi.fn(async () => fresh);
        const res = await run(sub('active'), list, refresh);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(list.mock.calls).toEqual([
          ['anthropic', sub('active')],
          ['anthropic', fresh],
        ]);
        expect([names(res).includes('anthropic:claude-x'), res.degraded]).toEqual([true, false]);
      });

      it('degrades without throwing when the refresh is rejected', async () => {
        const unauthorized = { models: [], degraded: true, unauthorized: true };
        const list = vi.fn(async () => unauthorized);
        const refresh = vi.fn(async () => {
          throw new ConnectError('provider_needs_reauth', Code.FailedPrecondition);
        });
        const res = await run(sub('active'), list, refresh);
        expect([list.mock.calls.length, res.degraded]).toEqual([1, true]);
      });

      it('never refreshes for an api key, even on 401', async () => {
        const list = vi.fn(async () => ({ models: [], degraded: true, unauthorized: true }));
        const refresh = vi.fn();
        const res = await run(key, list, refresh);
        expect([refresh.mock.calls.length, list.mock.calls.length, res.degraded]).toEqual([
          0,
          1,
          true,
        ]);
      });
    });

    it('only queries providers the user can use', async () => {
      const catalog = catalogOf({});
      const creds = { [`${ID}/openai`]: key, [`${ID}/anthropic`]: sub('needs_reauth') };
      const { d } = deps(creds, { catalog });
      await createListModels(d)(reqOf());
      expect(vi.mocked(catalog!.list).mock.calls.map((c) => c[0])).toEqual(['openai']);
    });
  });

  it('prices a default alias from the catalogue priceOf, mapping only input and output', async () => {
    const price = { inputPerMillion: 1, outputPerMillion: 5, cacheReadPerMillion: 0.1 };
    const priceOf = vi.fn((p: string, _c: Credential, m: string) =>
      p === 'anthropic' && m === 'claude-haiku-4-5' ? price : undefined,
    );
    const catalog = {
      list: vi.fn(async () => ({ models: [], degraded: false })),
      has: vi.fn(),
      priceOf,
      supportsEffortOf: vi.fn(() => false),
      contextLengthOf: vi.fn(),
    } as unknown as GenerateDeps['catalog'];
    const defaults = {
      frontier: [{ provider: 'anthropic' as const, model: 'claude-haiku-4-5' }],
      cheap: [],
    };
    const { d } = deps(all(), { catalog, defaults, allowlist: new Set() });
    const res = await createListModels(d)(reqOf());
    expect(res.models[0]?.pricing).toEqual({ inputPerMillion: 1, outputPerMillion: 5 });
    expect(priceOf).toHaveBeenCalledWith('anthropic', key, 'claude-haiku-4-5');
  });

  it('requires a ULID user_id before touching Vault', async () => {
    const { d, store } = deps();
    const err = await createListModels(d)(reqOf('')).catch((e: unknown) => e);
    expect((err as ConnectError).code).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it.each([
    ['sealed', new Error('vault read failed: HTTP 503')],
    ['unreachable', new TypeError('fetch failed')],
    ['timeout', new DOMException('timed out', 'TimeoutError')],
  ])('fails Unavailable without leaking details when Vault is %s', async (_name, cause) => {
    const { d, warn, store } = deps();
    store.getConnection.mockRejectedValue(cause);
    const err = await createListModels(d)(reqOf()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.Unavailable);
    expect((err as ConnectError).message).not.toContain(cause.message);
    expect(warn).toHaveBeenCalledWith({ provider: expect.any(String) }, expect.any(String));
  });

  describe('anthropic credential selection for the catalogue', () => {
    const doc = (authMode: AuthMode, s = sub('active')): Record<string, Stored> => ({
      [`${ID}/anthropic`]: { apiKey: key as never, subscription: s as never, authMode },
    });
    const keyHeaders = { 'x-api-key': 'k' };
    const subHeaders = { Authorization: 'Bearer a', 'anthropic-beta': 'oauth-2025-04-20' };
    const run = async (creds: Record<string, Stored>, subscriptionProviders: string[]) => {
      const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
        Response.json({ data: [{ id: 'claude-x' }] }),
      );
      const catalog = createProviderCatalog({
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => 1,
        openrouterBaseUrl: 'https://or.test',
        anthropicBaseUrl: 'https://ant.test',
        logger: { warn: vi.fn() },
      });
      const { d } = deps(creds, { catalog, subscriptionProviders } as Partial<GenerateDeps>);
      const res = await createListModels(d)(reqOf());
      return { res, headers: fetch.mock.calls.map((c) => c[1].headers) };
    };

    it.each([
      ['mode api_key: the key', doc('api_key'), ['anthropic'], keyHeaders],
      ['mode subscription: bearer and beta', doc('subscription'), ['anthropic'], subHeaders],
      [
        'needs_reauth: the key',
        doc('subscription', sub('needs_reauth')),
        ['anthropic'],
        keyHeaders,
      ],
      ['flag off: the key', doc('subscription'), [], keyHeaders],
    ])('lists with %s', async (_n, creds, subs, headers) => {
      const { res, headers: sent } = await run(creds, subs);
      expect(sent).toEqual([expect.objectContaining(headers)]);
      expect(names(res)).toContain('anthropic:claude-x');
    });

    it.each([
      ['flag off, no key', []],
      ['needs_reauth, no key', ['anthropic']],
    ])('lists no anthropic model and fetches nothing: %s', async (n, subs) => {
      const s = sub(n.startsWith('needs') ? 'needs_reauth' : 'active');
      const { res, headers } = await run({ [`${ID}/anthropic`]: s }, subs);
      expect([res.models, headers]).toEqual([[], []]);
    });
  });
});
