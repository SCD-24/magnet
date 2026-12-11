import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { startFakeProvider } from './fake-provider.test.helpers.js';
import type { FakeProvider } from './fake-provider.test.helpers.js';
import { buildAdapters } from './main.js';
import { EFFORTS } from './providers/types.js';
import type { Effort, ProviderAuth, ProviderRequest } from './providers/types.js';

/** A logger that drops everything, as `buildAdapters` takes it. */
export const silent = { warn: () => undefined, info: () => undefined } as unknown as Parameters<
  typeof buildAdapters
>[1];

/** An OpenRouter catalogue entry: only the fields the catalogue reader needs. */
const orModel = (id: string, parameters: string[]) => ({
  id,
  context_length: 200_000,
  architecture: { output_modalities: ['text'] },
  supported_parameters: parameters,
});

/** OpenRouter model whose catalogue entry lists `reasoning`. */
export const OR_REASONING = 'openrouter-reasoning/model';
/** OpenRouter model whose catalogue entry does not. */
export const OR_PLAIN = 'openrouter-plain/model';

/**
 * Start one loopback fake provider for the calling test file and clear its request log before
 * each test.
 * @returns accessors for the fake's URL, request log and the one generate request it saw.
 */
export function useFakeProvider() {
  let fake: FakeProvider;
  beforeAll(async () => {
    fake = await startFakeProvider([
      orModel(OR_REASONING, ['tools', 'reasoning', 'reasoning_effort']),
      orModel(OR_PLAIN, ['tools']),
    ]);
  });
  afterAll(async () => {
    await fake.close();
  });
  beforeEach(() => {
    fake.requests.length = 0;
  });
  return {
    url: () => fake.url,
    requests: () => fake.requests,
    /** Forget the requests seen so far. */
    reset: () => void (fake.requests.length = 0),
    /** The only generate request the fake received, as `{ path, body, headers }`. */
    sent() {
      const posts = fake.requests.filter((r) => r.method === 'POST');
      expect(posts).toHaveLength(1);
      const post = posts[0]!;
      return { path: post.path, headers: post.headers, body: post.body! };
    },
    /** Gateway config with every provider base URL pointing at the fake. */
    config(): Config {
      return configSchema.parse({
        LOG_LEVEL: 'silent',
        ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
        ANTHROPIC_BASE_URL: fake.url,
        OPENAI_BASE_URL: fake.url,
        OPENROUTER_BASE_URL: fake.url,
        CHATGPT_BASE_URL: fake.url,
        GEMINI_INTERACTIONS_BASE_URL: fake.url,
        GEMINI_BASE_URL: fake.url,
      });
    },
  };
}

/** An api-key credential as the adapters take it. */
export const apiAuth: ProviderAuth = { kind: 'api_key', apiKey: 'k' };
/** A subscription (oauth) credential as the adapters take it. */
export const oauthAuth: ProviderAuth = { kind: 'oauth', accessToken: 'at', accountId: 'acct' };

/** A neutral provider request; `over` overrides any field. */
export function request(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'm',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 4096,
    prefixHash: 'h',
    taskId: 't',
    ...over,
  };
}

/** Every effort level, then `undefined` for unset. */
export const LEVELS: (Effort | undefined)[] = [...EFFORTS, undefined];
/** `{ effort }`, or nothing for an unset effort. */
export const withEffort = (e: Effort | undefined): Partial<ProviderRequest> =>
  e === undefined ? {} : { effort: e };
