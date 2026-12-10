import { TaskClass } from '@magnet/guard-proto';
import type { ListModelsRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { classDefaultLists, configSchema } from './config.js';
import type { GenerateDeps } from './deps.js';
import { toDoc } from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import { createListModels } from './list-models.js';
import type { Credential } from './vault.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const key: Credential = { kind: 'api_key', apiKey: 'k', keyHint: 'k', connectedAt: 1 };
const reqOf = (userId = ID): ListModelsRequest => ({ userId }) as ListModelsRequest;
const names = (res: { models: { provider: string; model: string }[] }): string[] =>
  res.models.map((m) => `${m.provider}:${m.model}`);

function deps(creds: Record<string, Stored>, over: Partial<GenerateDeps> = {}) {
  const map = new Map(Object.entries(creds));
  const store = {
    getConnection: vi.fn(async (u: string, p: string) => toDoc(map.get(`${u}/${p}`))),
  };
  const d = {
    store,
    adapters: {},
    oauth: {},
    subscriptionProviders: ['anthropic'],
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep: vi.fn(async () => undefined),
    logger: { info: vi.fn(), warn: vi.fn() },
    ...over,
  } as unknown as GenerateDeps;
  return { d, store };
}

describe('ListModels with a Gemini key (shipped default lists)', () => {
  const shipped = configSchema.parse({});
  const defaults = { frontier: shipped.MODEL_FRONTIER, cheap: shipped.MODEL_CHEAP };
  const onlyGemini = { [`${ID}/gemini`]: key };

  it('offers the Gemini defaults, tagged for both task classes, with no catalogue', async () => {
    const { d } = deps(onlyGemini, { defaults, allowlist: new Set() });
    const res = await createListModels(d)(reqOf());
    expect(res.models.map((m) => [m.provider, m.model, m.defaultFor])).toEqual([
      ['gemini', 'gemini-4-hydrogen', [TaskClass.COORDINATOR]],
      ['gemini', 'gemini-3.5-flash-lite', [TaskClass.TRIAGE]],
    ]);
  });

  it('lists the live Gemini catalogue after the defaults', async () => {
    const catalog = {
      list: vi.fn(async (p: string) => ({
        models:
          p === 'gemini'
            ? [{ provider: 'gemini', model: 'gemini-2.0-flash', displayName: 'gemini-2.0-flash' }]
            : [],
        degraded: false,
      })),
      has: vi.fn(),
      priceOf: vi.fn(),
      supportsEffortOf: vi.fn(() => false),
      contextLengthOf: vi.fn(),
    } as unknown as GenerateDeps['catalog'];
    const { d } = deps(onlyGemini, { defaults, allowlist: new Set(), catalog });
    expect(names(await createListModels(d)(reqOf()))).toEqual([
      'gemini:gemini-4-hydrogen',
      'gemini:gemini-3.5-flash-lite',
      'gemini:gemini-2.0-flash',
    ]);
  });

  it('still lists the Gemini defaults when the Gemini catalogue read fails (degraded)', async () => {
    const catalog = {
      list: vi.fn(async () => ({ models: [], degraded: true })),
      has: vi.fn(),
      priceOf: vi.fn(),
      supportsEffortOf: vi.fn(() => false),
      contextLengthOf: vi.fn(),
    } as unknown as GenerateDeps['catalog'];
    const { d } = deps(onlyGemini, { defaults, allowlist: new Set(), catalog });
    const res = await createListModels(d)(reqOf());
    expect(res.degraded).toBe(true);
    expect(names(res)).toEqual(['gemini:gemini-4-hydrogen', 'gemini:gemini-3.5-flash-lite']);
  });

  it('lists Gemini together with Anthropic when both are connected (mixed providers)', async () => {
    const creds = { ...onlyGemini, [`${ID}/anthropic`]: key };
    const { d } = deps(creds, { defaults, allowlist: new Set() });
    const res = await createListModels(d)(reqOf());
    expect(names(res)).toEqual([
      'anthropic:claude-sonnet-4-5',
      'gemini:gemini-4-hydrogen',
      'anthropic:claude-haiku-4-5',
      'gemini:gemini-3.5-flash-lite',
    ]);
    expect(res.models[0]?.defaultFor).toEqual([TaskClass.COORDINATOR]);
    expect(res.models[1]?.defaultFor).toEqual([]);
  });

  it('offers Gemini defaults even when the deployed lists predate Gemini (env without it)', async () => {
    const legacy = configSchema.parse({
      MODEL_FRONTIER:
        'anthropic:claude-sonnet-4-5,openai:gpt-5,openrouter:anthropic/claude-sonnet-4.5',
      MODEL_CHEAP:
        'anthropic:claude-haiku-4-5,openai:gpt-5-mini,openrouter:anthropic/claude-haiku-4.5',
    });
    const { d } = deps(onlyGemini, { defaults: classDefaultLists(legacy), allowlist: new Set() });
    expect(names(await createListModels(d)(reqOf()))).toEqual([
      'gemini:gemini-4-hydrogen',
      'gemini:gemini-3.5-flash-lite',
    ]);
  });

  it('does not offer Gemini models to a user without a Gemini key', async () => {
    const { d } = deps({ [`${ID}/openai`]: key }, { defaults, allowlist: new Set() });
    expect(names(await createListModels(d)(reqOf())).some((n) => n.startsWith('gemini'))).toBe(
      false,
    );
  });
});
