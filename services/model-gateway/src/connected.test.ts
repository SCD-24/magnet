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
import type { GenerateDeps } from './deps.js';
import { apiKey, sub } from './generate.test.helpers.js';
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
  const connected: Connected = new Map([['openai', apiKey()]]);
  const req = { provider: 'openai', model: 'o3', taskClass: TaskClass.COORDINATOR };
  const run = (presence: 'yes' | 'no' | 'unknown') => {
    const has = vi.fn(async () => presence);
    const catalog = { list: vi.fn(), priceOf: vi.fn(), has };
    const deps = { defaults, allowlist: new Set<string>(), catalog } as unknown as Pick<
      GenerateDeps,
      'defaults' | 'allowlist' | 'catalog'
    >;
    return resolveCandidates(req as never, connected, deps);
  };

  it('accepts a listed model', async () => {
    expect(await run('yes')).toEqual([{ provider: 'openai', model: 'o3' }]);
  });

  it('keeps PermissionDenied for a model a healthy catalogue lacks', async () => {
    const err = await run('no').catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.PermissionDenied);
  });

  it('throws Unavailable when the catalogue is unknown', async () => {
    const err = await run('unknown').catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.Unavailable);
    expect(ConnectError.from(err).rawMessage).toBe('model catalogue unavailable');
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
