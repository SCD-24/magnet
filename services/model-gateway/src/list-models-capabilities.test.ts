import type { ListModelsRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { toDoc } from './generate.test.helpers.js';
import { createListModels } from './list-models.js';
import type { Credential } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const key: Credential = { kind: 'api_key', apiKey: 'k', keyHint: 'k', connectedAt: 1 };

describe('ListModels effort support and context length', () => {
  it('takes them from the catalogue entry, else the catalogue model-id map', async () => {
    const entry = { provider: 'anthropic', model: 'big', displayName: 'Big' };
    const catalog = {
      list: vi.fn(async (p: string) => ({
        models: p === 'anthropic' ? [{ ...entry, contextLength: 5, supportsEffort: false }] : [],
        degraded: false,
      })),
      has: vi.fn(),
      priceOf: vi.fn(),
      supportsEffortOf: vi.fn(() => true),
      contextLengthOf: vi.fn(() => 400_000),
    };
    const creds = new Map([`${ID}/anthropic`, `${ID}/openai`].map((k) => [k, key] as const));
    const d = {
      store: {
        getConnection: vi.fn(async (u: string, p: string) => toDoc(creds.get(`${u}/${p}`))),
      },
      subscriptionProviders: [],
      defaults: { frontier: [{ provider: 'anthropic', model: 'big' }], cheap: [] },
      allowlist: new Set(['openai:gpt-5']),
      catalog,
      logger: { info: vi.fn(), warn: vi.fn() },
    } as unknown as GenerateDeps;
    const res = await createListModels(d)({ userId: ID } as ListModelsRequest);
    const pick = (k: string) => res.models.find((m) => `${m.provider}:${m.model}` === k);
    expect(pick('anthropic:big')).toMatchObject({ supportsEffort: false, contextLength: 5 });
    expect(pick('openai:gpt-5')).toMatchObject({ supportsEffort: true, contextLength: 400_000 });
    expect(catalog.supportsEffortOf).toHaveBeenCalledWith('openai', key, 'gpt-5');
  });
});
