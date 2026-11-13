import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import {
  classCandidates,
  isSubscriptionAvailable,
  loadConnections,
  providersFor,
  resolveCandidates,
  selectCredential,
} from './connected.js';
import { PROVIDERS } from './config.js';
import type { Connected } from './connected.js';
import type { Credential } from './vault.js';
import type { GenerateDeps } from './deps.js';
import { NOW, apiKey, sub } from './generate.test.helpers.js';
import type { ConnectionDocument } from './vault-document.js';

const defaults: GenerateDeps['defaults'] = {
  frontier: [
    { provider: 'anthropic', model: 'big' },
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'openrouter', model: 'x' },
  ],
  cheap: [{ provider: 'openai', model: 'small' }],
};

describe('classCandidates', () => {
  it('returns every connected entry in list order', () => {
    const connected: Connected = new Map([
      ['openrouter', apiKey()],
      ['anthropic', apiKey()],
    ]);
    expect(classCandidates(TaskClass.COORDINATOR, connected, defaults)).toEqual([
      { provider: 'anthropic', model: 'big' },
      { provider: 'openrouter', model: 'x' },
    ]);
  });

  it('skips subscriptions awaiting re-authentication', () => {
    const connected: Connected = new Map([
      ['anthropic', sub({ status: 'needs_reauth' })],
      ['openai', sub()],
    ]);
    expect(classCandidates(TaskClass.COORDINATOR, connected, defaults)).toEqual([
      { provider: 'openai', model: 'gpt-5' },
    ]);
  });

  it('uses the cheap list for TRIAGE and is empty when nothing is connected', () => {
    expect(classCandidates(TaskClass.TRIAGE, new Map([['openai', apiKey()]]), defaults)).toEqual([
      { provider: 'openai', model: 'small' },
    ]);
    expect(classCandidates(TaskClass.TRIAGE, new Map(), defaults)).toEqual([]);
  });

  it('rejects any other task class', () => {
    try {
      classCandidates(TaskClass.UNSPECIFIED, new Map(), defaults);
      expect.unreachable();
    } catch (err) {
      expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    }
  });
});

describe('resolveCandidates with an explicit pair outside defaults and allowlist', () => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  type Presence = 'yes' | 'no' | 'unknown' | 'unauthorized';
  const req = { userId: 'u', provider: 'openai', model: 'o3', taskClass: TaskClass.COORDINATOR };
  const fresh = sub({ accessToken: 'at-fresh' });
  const run = (presence: Presence | Presence[], cred: Credential = apiKey(), refresh = vi.fn()) => {
    const answers = Array.isArray(presence) ? presence : [presence];
    const has = vi.fn<(p: string, c: Credential, m: string) => Promise<Presence>>(
      async () => answers.shift() ?? 'no',
    );
    const catalog = { list: vi.fn(), priceOf: vi.fn(), has };
    const deps = {
      defaults,
      allowlist: new Set<string>(),
      catalog,
      oauth: { refresh },
      now: () => NOW,
      logger,
    } as unknown as Parameters<typeof resolveCandidates>[2];
    const result = resolveCandidates(req as never, new Map([['openai', cred]]), deps);
    return { result, has, refresh };
  };
  const errOf = async (p: Promise<unknown>) => ConnectError.from(await p.catch((e: unknown) => e));

  it('accepts a listed model', async () => {
    expect(await run('yes').result).toEqual([{ provider: 'openai', model: 'o3' }]);
  });

  it('keeps PermissionDenied for a model a healthy catalogue lacks', async () => {
    expect((await errOf(run('no').result)).code).toBe(Code.PermissionDenied);
  });

  it('throws Unavailable when the catalogue is unknown', async () => {
    const err = await errOf(run('unknown').result);
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'model catalogue unavailable']);
  });

  it('never refreshes for an api key, even on 401', async () => {
    const { result, refresh, has } = run('unauthorized');
    const err = await errOf(result);
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'model catalogue unavailable']);
    expect([refresh.mock.calls.length, has.mock.calls.length]).toEqual([0, 1]);
  });

  it('refreshes an expired subscription token before the catalogue lookup', async () => {
    const refresh = vi.fn(async () => fresh);
    const { result, has } = run('yes', sub({ expiresAt: NOW }), refresh);
    expect(await result).toEqual([{ provider: 'openai', model: 'o3' }]);
    expect(refresh).toHaveBeenCalledWith('u', 'openai');
    expect(has.mock.calls).toEqual([['openai', fresh, 'o3']]);
  });

  it('refreshes once and retries once when the catalogue answers 401', async () => {
    const refresh = vi.fn(async () => fresh);
    const { result, has } = run(['unauthorized', 'yes'], sub(), refresh);
    expect(await result).toEqual([{ provider: 'openai', model: 'o3' }]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(has.mock.calls.map((c) => c[1])).toEqual([sub(), fresh]);
  });

  it('logs the provider and status, without marking, when the retry is still 401', async () => {
    const refresh = vi.fn(async () => fresh);
    const err = await errOf(run(['unauthorized', 'unauthorized'], sub(), refresh).result);
    expect(err.code).toBe(Code.Unavailable);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { provider: 'openai', status: 401 },
      'model catalogue still rejected the credential after refresh',
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(
      /at-fresh|at-old|accessToken|refreshToken/,
    );
  });

  it('answers provider_needs_reauth when the refresh after a 401 is rejected', async () => {
    const refresh = vi.fn(async () => {
      throw new ConnectError('provider_needs_reauth', Code.FailedPrecondition);
    });
    const err = await errOf(run('unauthorized', sub(), refresh).result);
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
  });
});

describe('providersFor', () => {
  it('names only the pinned provider for an explicit pair', () => {
    expect(providersFor({ provider: 'openai', model: 'o3' })).toEqual(['openai']);
  });

  it('names every provider when no pair is set', () => {
    expect(providersFor({ provider: '', model: '' })).toEqual(PROVIDERS);
    expect(providersFor({})).toEqual(PROVIDERS);
  });

  it('names none for a half-set pair or an unknown provider', () => {
    expect(providersFor({ provider: 'openai', model: '' })).toEqual([]);
    expect(providersFor({ provider: '', model: 'x' })).toEqual([]);
    expect(providersFor({ provider: 'acme', model: 'x' })).toEqual([]);
  });
});

describe('selectCredential', () => {
  const key = apiKey();
  const active = sub();
  const reauth = sub({ status: 'needs_reauth' });
  it.each<[string, ConnectionDocument | undefined, boolean, unknown]>([
    ['nothing stored', undefined, true, undefined],
    [
      'mode api_key: the key',
      { apiKey: key, subscription: active, authMode: 'api_key' },
      true,
      key,
    ],
    ['mode api_key, no key: none', { subscription: active, authMode: 'api_key' }, true, undefined],
    [
      'mode subscription: the subscription',
      { apiKey: key, subscription: active, authMode: 'subscription' },
      true,
      active,
    ],
    ['subscription only', { subscription: active, authMode: 'subscription' }, true, active],
    [
      'needs_reauth: the key',
      { apiKey: key, subscription: reauth, authMode: 'subscription' },
      true,
      key,
    ],
    [
      'needs_reauth, no key: none',
      { subscription: reauth, authMode: 'subscription' },
      true,
      undefined,
    ],
    [
      'unavailable: the key',
      { apiKey: key, subscription: active, authMode: 'subscription' },
      false,
      key,
    ],
    [
      'unavailable, no key: none',
      { subscription: active, authMode: 'subscription' },
      false,
      undefined,
    ],
    ['no subscription stored: the key', { apiKey: key, authMode: 'subscription' }, true, key],
  ])('%s', (_n, doc, available, expected) => {
    expect(selectCredential(doc, available)).toBe(expected);
  });

  it('never returns a needs_reauth subscription', () => {
    for (const authMode of ['api_key', 'subscription'] as const) {
      for (const available of [true, false]) {
        const cred = selectCredential({ subscription: reauth, authMode }, available);
        expect(cred).toBeUndefined();
      }
    }
  });

  it('gates only anthropic on the subscription flag', () => {
    expect(isSubscriptionAvailable('anthropic', [])).toBe(false);
    expect(isSubscriptionAvailable('anthropic', ['anthropic'])).toBe(true);
    expect(isSubscriptionAvailable('openai', [])).toBe(true);
  });
});

describe('loadConnections', () => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const deps = (doc: ConnectionDocument, subscriptionProviders: string[] = ['anthropic']) => ({
    store: { getConnection: vi.fn(async () => doc) },
    logger,
    subscriptionProviders,
  });
  const keyDoc: ConnectionDocument = { apiKey: apiKey(), authMode: 'api_key' };

  it('reads each requested provider once, defaulting to all', async () => {
    const d = deps(keyDoc);
    const one = await loadConnections(d as never, 'u', ['anthropic']);
    expect([...one.keys()]).toEqual(['anthropic']);
    expect(d.store.getConnection).toHaveBeenCalledTimes(1);
    d.store.getConnection.mockClear();
    await loadConnections(d as never, 'u');
    expect(d.store.getConnection).toHaveBeenCalledTimes(PROVIDERS.length);
  });

  it('keeps a needs_reauth subscription only as an unusable marker, and only when available', async () => {
    const reauth = sub({ status: 'needs_reauth' });
    const doc: ConnectionDocument = { subscription: reauth, authMode: 'subscription' };
    const on = await loadConnections(deps(doc) as never, 'u', ['anthropic', 'openai']);
    expect([on.get('anthropic'), on.get('openai')]).toEqual([reauth, reauth]);
    const off = await loadConnections(deps(doc, []) as never, 'u', ['anthropic', 'openai']);
    expect([off.has('anthropic'), off.get('openai')]).toEqual([false, reauth]);
    const apiMode = await loadConnections(deps({ ...doc, authMode: 'api_key' }) as never, 'u');
    expect(apiMode.size).toBe(0);
  });

  it('drops an unavailable anthropic subscription, keeping a stored key', async () => {
    const doc: ConnectionDocument = {
      apiKey: apiKey(),
      subscription: sub(),
      authMode: 'subscription',
    };
    const off = await loadConnections(deps(doc, []) as never, 'u', ['anthropic']);
    expect(off.get('anthropic')).toEqual(apiKey());
  });
});
