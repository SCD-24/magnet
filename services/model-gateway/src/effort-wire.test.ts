import { describe, expect, it } from 'vitest';
import {
  LEVELS,
  OR_REASONING,
  apiAuth,
  oauthAuth,
  request,
  silent,
  useFakeProvider,
  withEffort,
} from './effort-wire.test.helpers.js';
import { buildAdapters } from './main.js';
import { ANTHROPIC_THINKING_BUDGET } from './model-capabilities.js';
import { EFFORTS } from './providers/types.js';

/**
 * Wire-level effort tests (#1217). The real adapters and the real SDK clients (Anthropic and
 * OpenAI SDKs, fetch for ChatGPT) talk to a loopback fake provider, and the assertions are on the
 * JSON body that actually reached the socket. No provider key or internet is used. This pins the
 * request shape the providers are documented to accept; it cannot prove a live provider accepts it.
 */

const wire = useFakeProvider();
const sent = wire.sent;
const adapters = () => buildAdapters(wire.config(), silent);

describe('anthropic, a model that takes output_config.effort', () => {
  it.each(LEVELS)('%s', async (effort) => {
    const reply = await adapters().anthropic.generate(
      apiAuth,
      request({ model: 'claude-opus-4-6', ...withEffort(effort) }),
    );
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    const { path, body } = sent();
    expect(path).toBe('/v1/messages');
    expect(body['max_tokens']).toBe(4096);
    expect(body).not.toHaveProperty('thinking');
    if (effort === undefined) expect(body).not.toHaveProperty('output_config');
    else expect(body['output_config']).toEqual({ effort });
  });

  it('the subscription (oauth) request carries the same effort next to the oauth beta header', async () => {
    await adapters().anthropic.generate(
      oauthAuth,
      request({ model: 'claude-sonnet-4-6', effort: 'medium' }),
    );
    const { headers, body } = sent();
    expect(headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(headers.authorization).toBe('Bearer at');
    expect(body['output_config']).toEqual({ effort: 'medium' });
  });
});

describe('anthropic, a model that takes an extended-thinking budget', () => {
  it.each(LEVELS)('%s', async (effort) => {
    await adapters().anthropic.generate(
      apiAuth,
      request({ model: 'claude-haiku-4-5', maxTokens: 100, ...withEffort(effort) }),
    );
    const { body } = sent();
    expect(body).not.toHaveProperty('output_config');
    if (effort === undefined) {
      expect(body).not.toHaveProperty('thinking');
      expect(body['max_tokens']).toBe(100);
      return;
    }
    const budget = ANTHROPIC_THINKING_BUDGET[effort];
    expect(body['thinking']).toEqual({ type: 'enabled', budget_tokens: budget });
    // Documented acceptance rule: budget_tokens >= 1024 and < max_tokens.
    expect(budget).toBeGreaterThanOrEqual(1024);
    expect(body['max_tokens']).toBeGreaterThan(budget);
  });

  it.each([1, 2048, 24_576, 30_000])(
    'keeps max_tokens above the budget for a caller max_tokens of %i',
    async (maxTokens) => {
      for (const effort of EFFORTS) {
        wire.reset();
        await adapters().anthropic.generate(
          apiAuth,
          request({ model: 'claude-haiku-4-5', maxTokens, effort }),
        );
        const { body } = sent();
        const budget = ANTHROPIC_THINKING_BUDGET[effort];
        expect(body['max_tokens'] as number).toBeGreaterThan(budget);
        expect(body['max_tokens'] as number).toBeGreaterThanOrEqual(maxTokens);
      }
    },
  );
});

describe('anthropic, a model with no effort control', () => {
  it('sends nothing extra even if an effort reaches the adapter', async () => {
    await adapters().anthropic.generate(
      apiAuth,
      request({ model: 'claude-3-5-haiku-20241022', effort: 'high' }),
    );
    const { body } = sent();
    expect(body).not.toHaveProperty('output_config');
    expect(body).not.toHaveProperty('thinking');
  });
});

describe('openai (first-party Chat Completions)', () => {
  it.each(LEVELS)('%s', async (effort) => {
    const reply = await adapters().openai.generate(
      apiAuth,
      request({ model: 'gpt-5', ...withEffort(effort) }),
    );
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    const { path, body } = sent();
    expect(path).toBe('/v1/chat/completions');
    expect(body).not.toHaveProperty('reasoning');
    if (effort === undefined) expect(body).not.toHaveProperty('reasoning_effort');
    else expect(body['reasoning_effort']).toBe(effort);
    // Sent alongside the other fields the adapter always sends.
    expect(body['max_completion_tokens']).toBe(4096);
    expect(body['stream']).toBe(true);
    expect(body['stream_options']).toEqual({ include_usage: true });
  });
});

describe('openrouter', () => {
  it.each(LEVELS)('%s', async (effort) => {
    const reply = await adapters().openrouter.generate(
      apiAuth,
      request({ model: OR_REASONING, ...withEffort(effort) }),
    );
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    const { path, body } = sent();
    expect(path).toBe('/chat/completions');
    expect(body).not.toHaveProperty('reasoning_effort');
    if (effort === undefined) expect(body).not.toHaveProperty('reasoning');
    else expect(body['reasoning']).toEqual({ effort });
  });
});

describe('chatgpt (subscription, Responses API)', () => {
  it.each(LEVELS)('%s', async (effort) => {
    const reply = await adapters().chatgpt.generate(
      oauthAuth,
      request({ model: 'gpt-5', ...withEffort(effort) }),
    );
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    const { path, headers, body } = sent();
    expect(path).toBe('/codex/responses');
    expect(headers.authorization).toBe('Bearer at');
    expect(headers['chatgpt-account-id']).toBe('acct');
    expect(body).not.toHaveProperty('reasoning_effort');
    if (effort === undefined) {
      expect(body).not.toHaveProperty('reasoning');
      expect(body).not.toHaveProperty('include');
    } else {
      expect(body['reasoning']).toEqual({ effort });
      expect(body['include']).toEqual(['reasoning.encrypted_content']);
    }
  });
});

describe('gemini (Interactions API)', () => {
  const expected = {
    'gemini-4-carbon': { low: 'low', medium: 'medium', high: 'high' },
    'gemini-4-hydrogen': { low: 'low', medium: 'medium', high: 'high' },
    'gemini-3.5-flash-lite': { low: 'low', medium: 'medium', high: 'high' },
    'gemini-3-pro-preview': { low: 'low', medium: 'high', high: 'high' },
  } as const;

  it.each(Object.keys(expected) as (keyof typeof expected)[])('%s', async (model) => {
    for (const effort of LEVELS) {
      wire.reset();
      const reply = await adapters().gemini.generate(
        apiAuth,
        request({ model, ...withEffort(effort) }),
      );
      expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(reply.usage).toMatchObject({ inputTokens: 1, outputTokens: 1 });
      const { path, headers, body } = sent();
      expect(path).toBe('/v1beta/interactions');
      expect(headers['x-goog-api-key']).toBe('k');
      expect(headers.authorization).toBeUndefined();
      expect(body).toMatchObject({ model, stream: true, store: false });
      const config = body['generation_config'] as Record<string, unknown>;
      expect(config['max_output_tokens']).toBe(4096);
      if (effort === undefined) expect(config).not.toHaveProperty('thinking_level');
      else expect(config['thinking_level']).toBe(expected[model][effort]);
    }
  });

  it('verifies the key with one models list and sends nothing else', async () => {
    await adapters().gemini.verify(apiAuth);
    const [only] = wire.requests();
    expect([only?.method, only?.path, wire.requests().length]).toEqual([
      'GET',
      '/v1beta/models',
      1,
    ]);
    expect(only?.headers['x-goog-api-key']).toBe('k');
  });
});
