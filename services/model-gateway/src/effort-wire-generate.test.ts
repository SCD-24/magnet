import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import {
  LEVELS,
  OR_PLAIN,
  OR_REASONING,
  silent,
  useFakeProvider,
} from './effort-wire.test.helpers.js';
import { fakeStore, ID, NOW, apiKey, sub } from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import { createGenerate } from './generate.js';
import { buildAdapters } from './main.js';
import { ANTHROPIC_THINKING_BUDGET } from './model-capabilities.js';
import { createProviderCatalog } from './provider-catalog.js';
import { EFFORTS } from './providers/types.js';
import type { CredentialStore } from './vault.js';

const wire = useFakeProvider();
const sent = wire.sent;

const ANTHROPIC_MODELS: [string, 'effort' | 'budget' | 'none'][] = [
  ['claude-opus-4-5-20251101', 'effort'],
  ['claude-opus-4-6', 'effort'],
  ['claude-opus-4-7', 'effort'],
  ['claude-opus-4-8', 'effort'],
  ['claude-sonnet-4-6', 'effort'],
  ['claude-sonnet-4-5-20250929', 'budget'],
  ['claude-haiku-4-5', 'budget'],
  ['claude-opus-4-1-20250805', 'budget'],
  ['claude-3-7-sonnet-20250219', 'budget'],
  ['claude-3-5-haiku-20241022', 'none'],
];
const OPENAI_MODELS: [string, boolean][] = [
  ['gpt-5', true],
  ['gpt-5-mini', true],
  ['o3', true],
  ['o1', true],
  ['o1-mini', false],
  ['gpt-5-chat-latest', false],
  ['gpt-5-pro', false],
  ['gpt-4.1', false],
];
const GEMINI_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3-pro-preview',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
];
const ALLOWLIST = [
  ...ANTHROPIC_MODELS.map(([m]) => `anthropic:${m}`),
  ...OPENAI_MODELS.map(([m]) => `openai:${m}`),
  ...GEMINI_MODELS.map((m) => `gemini:${m}`),
];

function generateAgainstFake(
  creds: Record<string, Stored>,
  opts: {
    openaiBaseUrl?: string;
    subscriptions?: Provider[];
    geminiApi?: 'interactions' | 'openai_compat';
  } = {},
) {
  const geminiApi = opts.geminiApi ?? 'interactions';
  const catalog = createProviderCatalog({
    fetch,
    now: () => NOW,
    openrouterBaseUrl: wire.url(),
    anthropicBaseUrl: wire.url(),
    openaiBaseUrl: opts.openaiBaseUrl ?? 'https://api.openai.com',
    geminiBaseUrl: wire.url(),
    ...(geminiApi === 'interactions' ? { geminiInteractionsBaseUrl: wire.url() } : {}),
    logger: { warn: vi.fn() },
  });
  const deps: GenerateDeps = {
    store: fakeStore(creds) as unknown as CredentialStore,
    adapters: buildAdapters({ ...wire.config(), GEMINI_API: geminiApi }, silent),
    oauth: { start: vi.fn(), complete: vi.fn(), refresh: vi.fn() },
    subscriptionProviders: opts.subscriptions ?? [],
    defaults: {
      frontier: [{ provider: 'anthropic', model: 'claude-opus-4-6' }],
      cheap: [{ provider: 'anthropic', model: 'claude-opus-4-6' }],
    },
    allowlist: new Set(ALLOWLIST),
    catalog,
    sleep: async () => undefined,
    now: () => NOW,
    logger: { info: () => undefined, warn: () => undefined },
  };
  const handler = createGenerate(deps);
  return (provider: string, model: string, effort: string | undefined, maxTokens = 4096) =>
    handler({
      userId: ID,
      agentId: ID,
      taskId: '',
      taskClass: TaskClass.COORDINATOR,
      system: 'sys',
      provider,
      model,
      maxTokens,
      messages: [{ role: MessageRole.USER, text: 'hi' }],
      ...(effort === undefined ? {} : { effort }),
    } as GenerateRequest);
}

describe('effort through generate(): level x model class', () => {
  const keys = { [`${ID}/anthropic`]: apiKey('sk-ant'), [`${ID}/openai`]: apiKey('sk-oai') };

  describe.each(ANTHROPIC_MODELS)('anthropic %s (%s)', (model, mode) => {
    it.each(LEVELS)('%s', async (effort) => {
      await generateAgainstFake(keys)('anthropic', model, effort, 100);
      const { body } = sent();
      if (effort !== undefined && mode === 'effort') {
        expect(body['output_config']).toEqual({ effort });
        expect(body).not.toHaveProperty('thinking');
        expect(body['max_tokens']).toBe(100);
      } else if (effort !== undefined && mode === 'budget') {
        const budget = ANTHROPIC_THINKING_BUDGET[effort];
        expect(body['thinking']).toEqual({ type: 'enabled', budget_tokens: budget });
        expect(body['max_tokens']).toBeGreaterThan(budget);
        expect(body).not.toHaveProperty('output_config');
      } else {
        expect(body).not.toHaveProperty('output_config');
        expect(body).not.toHaveProperty('thinking');
        expect(body['max_tokens']).toBe(100);
      }
    });
  });

  describe.each(OPENAI_MODELS)('openai %s (effort supported: %s)', (model, supported) => {
    it.each(LEVELS)('%s', async (effort) => {
      await generateAgainstFake(keys)('openai', model, effort);
      const { path, body } = sent();
      expect(path).toBe('/v1/chat/completions');
      expect(body).not.toHaveProperty('reasoning');
      if (effort !== undefined && supported) expect(body['reasoning_effort']).toBe(effort);
      else expect(body).not.toHaveProperty('reasoning_effort');
    });
  });

  it('treats an empty effort like an unset one', async () => {
    await generateAgainstFake(keys)('anthropic', 'claude-opus-4-6', '');
    expect(sent().body).not.toHaveProperty('output_config');
  });

  it('refuses an effort outside low, medium and high before any request is made', async () => {
    for (const bad of ['xhigh', 'max', 'LOW']) {
      await expect(generateAgainstFake(keys)('anthropic', 'claude-opus-4-6', bad)).rejects.toThrow(
        /effort must be low, medium or high/,
      );
    }
    expect(wire.requests()).toEqual([]);
  });
});

describe('effort through generate(): openrouter, the catalogue entry decides', () => {
  const orKeys = { [`${ID}/openrouter`]: apiKey('sk-or') };

  it.each(EFFORTS)('a model listing reasoning gets reasoning.effort %s', async (effort) => {
    await generateAgainstFake(orKeys)('openrouter', OR_REASONING, effort);
    const { path, body } = sent();
    expect(path).toBe('/chat/completions');
    expect(body['reasoning']).toEqual({ effort });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each(EFFORTS)('a model without reasoning gets nothing extra for %s', async (effort) => {
    await generateAgainstFake(orKeys)('openrouter', OR_PLAIN, effort);
    const { body } = sent();
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('sends nothing extra when the effort is unset', async () => {
    await generateAgainstFake(orKeys)('openrouter', OR_REASONING, undefined);
    const { body } = sent();
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('reasoning_effort');
  });
});

describe('effort through generate(): gemini', () => {
  const keys = { [`${ID}/gemini`]: apiKey('AIza-key') };
  const thinkingLevel = () => {
    const { path, body } = sent();
    const config = body['generation_config'] as Record<string, unknown>;
    return { path, level: config['thinking_level'] };
  };

  describe('Interactions API: the catalogue lists thinking levels per model', () => {
    const LEVEL_OF: Record<string, Record<'low' | 'medium' | 'high', string>> = {
      'gemini-4-hydrogen': { low: 'low', medium: 'medium', high: 'high' },
      'gemini-3.5-flash-lite': { low: 'low', medium: 'medium', high: 'high' },
      'gemini-3-pro-preview': { low: 'low', medium: 'high', high: 'high' },
    };

    describe.each(Object.keys(LEVEL_OF))('%s', (model) => {
      it.each(EFFORTS)('%s', async (effort) => {
        await generateAgainstFake(keys)('gemini', model, effort);
        expect(thinkingLevel()).toEqual({
          path: '/v1beta/interactions',
          level: LEVEL_OF[model]![effort],
        });
      });

      it('sends no thinking_level when the effort is unset', async () => {
        await generateAgainstFake(keys)('gemini', model, undefined);
        expect(thinkingLevel().level).toBeUndefined();
      });
    });

    it.each(['gemini-2.5-pro', 'gemini-2.0-flash'])(
      '%s has no thinking level, so no effort is sent',
      async (model) => {
        for (const effort of EFFORTS) await generateAgainstFake(keys)('gemini', model, effort);
        expect(wire.requests().filter((r) => r.method === 'POST')).toHaveLength(EFFORTS.length);
        for (const r of wire.requests().filter((x) => x.method === 'POST')) {
          expect(r.path).toBe('/v1beta/interactions');
          expect(r.body!['generation_config']).not.toHaveProperty('thinking_level');
        }
      },
    );
  });

  describe('OpenAI-compatible mode: reasoning_effort for 2.5 and later only', () => {
    const generate = () => generateAgainstFake(keys, { geminiApi: 'openai_compat' });

    it.each(EFFORTS)('gemini-2.5-pro sends reasoning_effort %s', async (effort) => {
      await generate()('gemini', 'gemini-2.5-pro', effort);
      const { path, body } = sent();
      expect(path).toBe('/chat/completions');
      expect(body['reasoning_effort']).toBe(effort);
      expect(body).not.toHaveProperty('reasoning');
    });

    it.each(EFFORTS)('gemini-2.0-flash drops effort %s', async (effort) => {
      await generate()('gemini', 'gemini-2.0-flash', effort);
      const { body } = sent();
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('reasoning');
    });

    it('sends no reasoning_effort when the effort is unset', async () => {
      await generate()('gemini', 'gemini-2.5-pro', undefined);
      expect(sent().body).not.toHaveProperty('reasoning_effort');
    });
  });
});

describe('effort through generate(): chatgpt subscription', () => {
  const subKeys = { [`${ID}/openai`]: sub() };
  const opts = { subscriptions: ['openai' as const] };

  it.each(EFFORTS)('sends reasoning.effort %s and the encrypted-content include', async (e) => {
    await generateAgainstFake(subKeys, opts)('openai', 'gpt-5', e);
    const { path, body } = sent();
    expect(path).toBe('/codex/responses');
    expect(body['reasoning']).toEqual({ effort: e });
    expect(body['include']).toEqual(['reasoning.encrypted_content']);
  });

  it('sends neither when the effort is unset, or the model takes none', async () => {
    const generate = generateAgainstFake(subKeys, opts);
    await generate('openai', 'gpt-5', undefined);
    await generate('openai', 'gpt-5-chat-latest', 'high');
    const bodies = wire.requests().map((r) => r.body!);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).not.toHaveProperty('reasoning');
      expect(body).not.toHaveProperty('include');
    }
  });
});

describe('effort through generate(): OpenAI-compatible base URL (vLLM and the like)', () => {
  const keys = { [`${ID}/openai`]: apiKey('sk-oai') };

  it.each(EFFORTS)('drops effort %s before the adapter: no reasoning field at all', async (e) => {
    const generate = generateAgainstFake(keys, { openaiBaseUrl: 'http://vllm.internal:8000' });
    for (const [model] of OPENAI_MODELS) await generate('openai', model, e);
    expect(wire.requests()).toHaveLength(OPENAI_MODELS.length);
    for (const r of wire.requests()) {
      expect(r.path).toBe('/v1/chat/completions');
      expect(r.body).not.toHaveProperty('reasoning_effort');
      expect(r.body).not.toHaveProperty('reasoning');
    }
  });
});
