import { Code, ConnectError } from '@connectrpc/connect';
import { ModelResolveStatus, ModelSource, TaskClass } from '@magnet/guard-proto';
import type { ResolveModelRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { toDoc } from './generate.test.helpers.js';
import { classDefaultLists, configSchema } from './config.js';
import { createResolveModel } from './resolve-model.js';
import type { Credential } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = '01BX5ZZKBKACTAV9WEVGEMMVRZ';

const key: Credential = { kind: 'api_key', apiKey: 'k', keyHint: 'k', connectedAt: 1 };
const sub = (status: 'active' | 'needs_reauth'): Credential => ({
  kind: 'subscription',
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: 1,
  label: 'l',
  connectedAt: 1,
  status,
});
const all = (user = ID): Record<string, Credential> => ({
  [`${user}/anthropic`]: key,
  [`${user}/openai`]: key,
  [`${user}/openrouter`]: key,
});
const reqOf = (over: Partial<ResolveModelRequest> = {}): ResolveModelRequest =>
  ({
    userId: ID,
    taskClass: TaskClass.COORDINATOR,
    provider: '',
    model: '',
    ...over,
  }) as ResolveModelRequest;

function setup(creds: Record<string, Credential> = all(), over: Partial<GenerateDeps> = {}) {
  const warn = vi.fn();
  const map = new Map(Object.entries(creds));
  const store = {
    getConnection: vi.fn(async (u: string, p: string) => toDoc(map.get(`${u}/${p}`))),
  };
  const generate = vi.fn();
  const adapter = { generate, verify: vi.fn() };
  const deps = {
    store,
    adapters: { anthropic: adapter, openai: adapter, openrouter: adapter, chatgpt: adapter },
    oauth: {},
    subscriptionProviders: ['anthropic'],
    defaults: {
      frontier: [
        { provider: 'anthropic', model: 'big' },
        { provider: 'openai', model: 'gpt-5' },
      ],
      cheap: [{ provider: 'openai', model: 'small' }],
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn },
    ...over,
  } as unknown as GenerateDeps;
  return { handler: createResolveModel(deps), store, warn, generate };
}

describe('ResolveModel', () => {
  it('reports an explicit pair on a connected provider as an agent override', async () => {
    const { handler, generate } = setup();
    expect(await handler(reqOf({ provider: 'openai', model: 'gpt-5' }))).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.OK,
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it('uses the first connected frontier model when there is no override', async () => {
    const { handler } = setup({ [`${ID}/openai`]: key });
    expect(await handler(reqOf())).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      source: ModelSource.CLASS_DEFAULT,
      status: ModelResolveStatus.OK,
    });
  });

  it('uses the cheap list for TRIAGE', async () => {
    const { handler } = setup();
    const res = await handler(reqOf({ taskClass: TaskClass.TRIAGE }));
    expect(res).toMatchObject({
      provider: 'openai',
      model: 'small',
      status: ModelResolveStatus.OK,
    });
    expect(res.source).toBe(ModelSource.CLASS_DEFAULT);
  });

  it('reports provider_not_connected for an override without swapping to a default', async () => {
    const { handler } = setup({ [`${ID}/anthropic`]: key });
    expect(await handler(reqOf({ provider: 'openai', model: 'gpt-5' }))).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.PROVIDER_NOT_CONNECTED,
    });
  });

  it('reports provider_not_connected for an unlisted model on a disconnected provider', async () => {
    const { handler } = setup({ [`${ID}/anthropic`]: key });
    const res = await handler(reqOf({ provider: 'openai', model: 'o3' }));
    expect(res.status).toBe(ModelResolveStatus.PROVIDER_NOT_CONNECTED);
  });

  it('reports provider_needs_reauth for an override on an expired subscription', async () => {
    const { handler } = setup({ ...all(), [`${ID}/openai`]: sub('needs_reauth') });
    expect(await handler(reqOf({ provider: 'openai', model: 'gpt-5' }))).toMatchObject({
      provider: 'openai',
      model: 'gpt-5',
      status: ModelResolveStatus.PROVIDER_NEEDS_REAUTH,
    });
  });

  it('reports provider_needs_reauth when only a reauth subscription backs the class default', async () => {
    const { handler } = setup({ [`${ID}/anthropic`]: sub('needs_reauth') });
    const res = await handler(reqOf());
    expect(res.status).toBe(ModelResolveStatus.PROVIDER_NEEDS_REAUTH);
    expect(res.source).toBe(ModelSource.CLASS_DEFAULT);
  });

  it('reports provider_not_connected for an anthropic subscription while the flag is off', async () => {
    const { handler } = setup(
      { [`${ID}/anthropic`]: sub('active') },
      { subscriptionProviders: [] },
    );
    const pinned = await handler(reqOf({ provider: 'anthropic', model: 'big' }));
    expect([pinned.status, (await handler(reqOf())).status]).toEqual([
      ModelResolveStatus.PROVIDER_NOT_CONNECTED,
      ModelResolveStatus.PROVIDER_NOT_CONNECTED,
    ]);
  });

  it('reports provider_not_connected for the class default when nothing is connected', async () => {
    const { handler } = setup({});
    expect((await handler(reqOf())).status).toBe(ModelResolveStatus.PROVIDER_NOT_CONNECTED);
  });

  it('reports model_not_allowed for a pair outside the catalogue and allowlist', async () => {
    const { handler } = setup();
    expect(await handler(reqOf({ provider: 'openai', model: 'nope' }))).toEqual({
      provider: 'openai',
      model: 'nope',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.MODEL_NOT_ALLOWED,
    });
  });

  it('accepts a catalogue model on a usable provider', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'yes') };
    const { handler } = setup(all(), { catalog } as unknown as Partial<GenerateDeps>);
    expect(await handler(reqOf({ provider: 'openai', model: 'o3' }))).toMatchObject({
      model: 'o3',
      status: ModelResolveStatus.OK,
    });
  });

  it('resolves a Gemini pin with a Gemini key, and reports provider_not_connected without one', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'yes') };
    const extra = { catalog, adapters: { gemini: { generate: vi.fn(), verify: vi.fn() } } };
    const withKey = setup(
      { ...all(), [`${ID}/gemini`]: key },
      extra as unknown as Partial<GenerateDeps>,
    );
    expect(
      await withKey.handler(reqOf({ provider: 'gemini', model: 'gemini-4-hydrogen' })),
    ).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: ModelSource.AGENT_OVERRIDE,
      status: ModelResolveStatus.OK,
    });
    const without = setup(all(), extra as unknown as Partial<GenerateDeps>);
    expect(
      await without.handler(reqOf({ provider: 'gemini', model: 'gemini-4-hydrogen' })),
    ).toMatchObject({
      status: ModelResolveStatus.PROVIDER_NOT_CONNECTED,
    });
  });

  it('refreshes an expired subscription token before the catalogue lookup', async () => {
    const expired = { ...sub('active'), expiresAt: 1 };
    const fresh = { ...sub('active'), accessToken: 'fresh', expiresAt: 10 ** 13 };
    const refresh = vi.fn(async () => fresh);
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'yes') };
    const { handler } = setup({ ...all(), [`${ID}/openai`]: expired }, {
      catalog,
      oauth: { refresh },
      now: () => 1_000,
    } as unknown as Partial<GenerateDeps>);
    const res = await handler(reqOf({ provider: 'openai', model: 'o3' }));
    expect(res.status).toBe(ModelResolveStatus.OK);
    expect(refresh).toHaveBeenCalledWith(ID, 'openai');
    expect(catalog.has).toHaveBeenCalledWith('openai', fresh, 'o3');
  });

  it('reports model_not_allowed when a healthy catalogue lacks the model', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'no') };
    const { handler } = setup(all(), { catalog } as unknown as Partial<GenerateDeps>);
    const res = await handler(reqOf({ provider: 'openai', model: 'o3' }));
    expect(res.status).toBe(ModelResolveStatus.MODEL_NOT_ALLOWED);
  });

  it('fails Unavailable (not model_not_allowed) when the catalogue is unknown', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'unknown') };
    const { handler } = setup(all(), { catalog } as unknown as Partial<GenerateDeps>);
    const err = await handler(reqOf({ provider: 'openai', model: 'o3' })).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.Unavailable);
    expect(ConnectError.from(err).rawMessage).toBe('model catalogue unavailable');
  });

  it('never consults the catalogue for defaults, allowlisted pairs or class defaults', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'unknown') };
    const { handler } = setup(all(), { catalog } as unknown as Partial<GenerateDeps>);
    for (const r of [
      reqOf({ provider: 'anthropic', model: 'big' }),
      reqOf({ provider: 'openai', model: 'gpt-5' }),
      reqOf({ provider: 'openrouter', model: 'meta/llama:free' }),
      reqOf(),
    ]) {
      expect((await handler(r)).status).toBe(ModelResolveStatus.OK);
    }
    expect(catalog.has).not.toHaveBeenCalled();
  });

  it('reports model_not_allowed for an unknown provider', async () => {
    const { handler, store } = setup();
    const res = await handler(reqOf({ provider: 'acme', model: 'x' }));
    expect(res.status).toBe(ModelResolveStatus.MODEL_NOT_ALLOWED);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('reads only the pinned provider for an override, all providers for a class default', async () => {
    const { handler, store } = setup();
    expect((await handler(reqOf({ provider: 'openai', model: 'gpt-5' }))).status).toBe(
      ModelResolveStatus.OK,
    );
    expect(store.getConnection.mock.calls.map((c) => c[1])).toEqual(['openai']);
    store.getConnection.mockClear();
    await handler(reqOf());
    expect(store.getConnection).toHaveBeenCalledTimes(4);
  });

  it('reports provider_not_connected for an override whose provider is not stored', async () => {
    const { handler, store } = setup({ [`${ID}/anthropic`]: key });
    const res = await handler(reqOf({ provider: 'openai', model: 'gpt-5' }));
    expect(res.status).toBe(ModelResolveStatus.PROVIDER_NOT_CONNECTED);
    expect(store.getConnection).toHaveBeenCalledTimes(1);
  });

  it('only consults the requesting user’s credentials', async () => {
    const { handler, store } = setup({ [`${OTHER}/anthropic`]: key });
    expect((await handler(reqOf())).status).toBe(ModelResolveStatus.PROVIDER_NOT_CONNECTED);
    expect(new Set(store.getConnection.mock.calls.map((c) => c[0]))).toEqual(new Set([ID]));
  });

  it.each([
    ['bad user', reqOf({ userId: 'x' })],
    ['half pair', reqOf({ provider: 'openai' })],
    ['unspecified task class', reqOf({ taskClass: TaskClass.UNSPECIFIED })],
  ])('rejects %s as InvalidArgument', async (_n, r) => {
    const { handler } = setup();
    const err = await handler(r).catch((e: unknown) => e);
    expect((err as ConnectError).code).toBe(Code.InvalidArgument);
  });

  it('fails Unavailable without leaking details when Vault is down', async () => {
    const { handler, store, warn } = setup();
    store.getConnection.mockRejectedValue(new Error('vault read failed: HTTP 503'));
    const err = await handler(reqOf()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.Unavailable);
    expect((err as ConnectError).message).not.toContain('503');
    expect(warn).toHaveBeenCalled();
  });
});

describe('ResolveModel with a Gemini key (shipped default lists)', () => {
  const shipped = configSchema.parse({});
  const defaults = { frontier: shipped.MODEL_FRONTIER, cheap: shipped.MODEL_CHEAP };
  const onlyGemini = { [`${ID}/gemini`]: key };

  it('resolves the class default to a Gemini model when Gemini is the only connection', async () => {
    const { handler } = setup(onlyGemini, { defaults });
    expect(await handler(reqOf())).toEqual({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      source: ModelSource.CLASS_DEFAULT,
      status: ModelResolveStatus.OK,
    });
    expect(await handler(reqOf({ taskClass: TaskClass.TRIAGE }))).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      status: ModelResolveStatus.OK,
    });
  });

  it('resolves a Gemini default when the deployed lists predate Gemini (env without it)', async () => {
    const legacy = configSchema.parse({
      MODEL_FRONTIER:
        'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5',
      MODEL_CHEAP:
        'anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5',
    });
    const { handler } = setup(onlyGemini, { defaults: classDefaultLists(legacy) });
    expect(await handler(reqOf())).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      status: ModelResolveStatus.OK,
    });
  });

  it('keeps an earlier connected provider ahead of Gemini', async () => {
    const { handler } = setup({ ...onlyGemini, [`${ID}/openai`]: key }, { defaults });
    expect((await handler(reqOf())).provider).toBe('openai');
  });

  it('accepts a pinned default Gemini model without a catalogue read', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'unknown') };
    const { handler } = setup(onlyGemini, {
      defaults,
      catalog,
    } as unknown as Partial<GenerateDeps>);
    const res = await handler(reqOf({ provider: 'gemini', model: 'gemini-4-hydrogen' }));
    expect(res.status).toBe(ModelResolveStatus.OK);
    expect(catalog.has).not.toHaveBeenCalled();
  });

  it('accepts a pinned Gemini model listed in the user catalogue', async () => {
    const catalog = { list: vi.fn(), has: vi.fn(async () => 'yes') };
    const { handler } = setup(onlyGemini, {
      defaults,
      catalog,
    } as unknown as Partial<GenerateDeps>);
    const res = await handler(reqOf({ provider: 'gemini', model: 'gemini-2.0-flash' }));
    expect(res).toMatchObject({ provider: 'gemini', status: ModelResolveStatus.OK });
    expect(catalog.has).toHaveBeenCalledWith('gemini', key, 'gemini-2.0-flash');
  });

  it('reports provider_not_connected for a Gemini pin when only another provider is connected', async () => {
    const { handler } = setup({ [`${ID}/openai`]: key }, { defaults });
    const res = await handler(reqOf({ provider: 'gemini', model: 'gemini-4-hydrogen' }));
    expect(res.status).toBe(ModelResolveStatus.PROVIDER_NOT_CONNECTED);
  });

  it('reads the gemini connection when resolving a class default', async () => {
    const { handler, store } = setup(onlyGemini, { defaults });
    await handler(reqOf());
    expect(store.getConnection.mock.calls.map((c) => c[1])).toContain('gemini');
  });
});
