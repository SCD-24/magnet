import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './generate.js';
import { createListModels } from './list-models.js';
import { VaultKeyNotFoundError } from './vault.js';

const okVault = () => ({ getApiKey: vi.fn(async () => 'k'), invalidate: vi.fn() });
const noKeyVault = () => ({
  getApiKey: vi.fn(async () => {
    throw new VaultKeyNotFoundError('vault secret secret/llm/x not found');
  }),
  invalidate: vi.fn(),
});

function deps(over: Partial<GenerateDeps> = {}) {
  const warn = vi.fn();
  const adapter = { generate: vi.fn() };
  const d: GenerateDeps = {
    providers: {
      anthropic: { vault: okVault(), adapter },
      openai: { vault: okVault(), adapter },
      openrouter: { vault: okVault(), adapter },
    },
    defaults: {
      frontier: { provider: 'anthropic', model: 'big' },
      cheap: { provider: 'openai', model: 'small' },
    },
    allowlist: new Set(['openai:gpt-5', 'openrouter:meta/llama:free']),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn },
    ...over,
  };
  return { d, warn };
}

describe('ListModels', () => {
  it('lists defaults first, tagged, then the allowlist in order', async () => {
    const { d } = deps();
    const res = await createListModels(d)();
    expect(res.models).toEqual([
      {
        provider: 'anthropic',
        model: 'big',
        displayName: 'big',
        defaultFor: [TaskClass.COORDINATOR],
      },
      { provider: 'openai', model: 'small', displayName: 'small', defaultFor: [TaskClass.TRIAGE] },
      { provider: 'openai', model: 'gpt-5', displayName: 'gpt-5', defaultFor: [] },
      {
        provider: 'openrouter',
        model: 'meta/llama:free',
        displayName: 'meta/llama:free',
        defaultFor: [],
      },
    ]);
  });

  it('removes duplicates between the allowlist and the defaults', async () => {
    const { d } = deps({ allowlist: new Set(['anthropic:big', 'openai:small', 'openai:gpt-5']) });
    const res = await createListModels(d)();
    expect(res.models.map((m) => `${m.provider}:${m.model}`)).toEqual([
      'anthropic:big',
      'openai:small',
      'openai:gpt-5',
    ]);
  });

  it('tags one model with both classes when it is both defaults', async () => {
    const ref = { provider: 'anthropic' as const, model: 'big' };
    const { d } = deps({ defaults: { frontier: ref, cheap: ref }, allowlist: new Set() });
    const res = await createListModels(d)();
    expect(res.models).toEqual([
      {
        provider: 'anthropic',
        model: 'big',
        displayName: 'big',
        defaultFor: [TaskClass.COORDINATOR, TaskClass.TRIAGE],
      },
    ]);
  });

  it('omits providers with no key in Vault and logs only the provider', async () => {
    const { d, warn } = deps();
    d.providers.openai.vault = noKeyVault();
    const res = await createListModels(d)();
    expect(res.models.map((m) => m.provider)).toEqual(['anthropic', 'openrouter']);
    expect(warn).toHaveBeenCalledWith({ provider: 'openai' }, expect.any(String));
  });

  it.each([
    ['sealed', new Error('vault read failed: HTTP 503')],
    ['unreachable', new TypeError('fetch failed')],
    ['timeout', new DOMException('timed out', 'TimeoutError')],
    ['auth denied', new Error('vault read failed: HTTP 403')],
  ])('fails Unavailable without leaking details when Vault is %s', async (_name, cause) => {
    const { d, warn } = deps();
    d.providers.openai.vault = {
      getApiKey: vi.fn(async () => {
        throw cause;
      }),
      invalidate: vi.fn(),
    };
    const err = await createListModels(d)().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.Unavailable);
    expect((err as ConnectError).message).not.toContain(cause.message);
    expect(warn).toHaveBeenCalledWith({ provider: 'openai' }, expect.any(String));
  });

  it('checks each provider key once and returns empty when no keys exist', async () => {
    const { d } = deps();
    d.providers.anthropic.vault = noKeyVault();
    d.providers.openai.vault = noKeyVault();
    d.providers.openrouter.vault = noKeyVault();
    const res = await createListModels(d)();
    expect(res.models).toEqual([]);
    expect(d.providers.openai.vault.getApiKey).toHaveBeenCalledTimes(1);
  });
});
