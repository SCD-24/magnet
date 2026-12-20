import { afterAll, beforeAll, beforeEach, expect } from 'vitest';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { startFakeProvider } from './fake-provider.test.helpers.js';
import type { FakeProvider } from './fake-provider.test.helpers.js';
import { buildAdapters } from './main.js';
import { EFFORTS } from './providers/types.js';
import type { Effort, ProviderAuth, ProviderRequest } from './providers/types.js';

export const silent = { warn: () => undefined, info: () => undefined } as unknown as Parameters<
  typeof buildAdapters
>[1];

const orModel = (id: string, parameters: string[]) => ({
  id,
  context_length: 200_000,
  architecture: { output_modalities: ['text'] },
  supported_parameters: parameters,
});

export const OR_REASONING = 'openrouter-reasoning/model';
export const OR_PLAIN = 'openrouter-plain/model';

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
    reset: () => void (fake.requests.length = 0),
    sent() {
      const posts = fake.requests.filter((r) => r.method === 'POST');
      expect(posts).toHaveLength(1);
      const post = posts[0]!;
      return { path: post.path, headers: post.headers, body: post.body! };
    },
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

export const apiAuth: ProviderAuth = { kind: 'api_key', apiKey: 'k' };
export const oauthAuth: ProviderAuth = { kind: 'oauth', accessToken: 'at', accountId: 'acct' };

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

export const LEVELS: (Effort | undefined)[] = [...EFFORTS, undefined];
export const withEffort = (e: Effort | undefined): Partial<ProviderRequest> =>
  e === undefined ? {} : { effort: e };
