import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { classCandidates, loadConnections, providersFor, resolveCandidates } from './connected.js';
import { PROVIDERS } from './config.js';
import type { Connected } from './connected.js';
import type { GenerateDeps } from './deps.js';
import { apiKey, sub } from './generate.test.helpers.js';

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

describe('loadConnections', () => {
  const store = () => ({ get: vi.fn(async () => apiKey()) });
  const logger = { info: vi.fn(), warn: vi.fn() };

  it('reads each requested provider once, defaulting to all', async () => {
    const s = store();
    const one = await loadConnections(s as never, logger, 'u', ['anthropic']);
    expect([...one.keys()]).toEqual(['anthropic']);
    expect(s.get).toHaveBeenCalledTimes(1);
    s.get.mockClear();
    await loadConnections(s as never, logger, 'u');
    expect(s.get).toHaveBeenCalledTimes(PROVIDERS.length);
  });
});
