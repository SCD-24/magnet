/**
 * Unit test of the stub model provider against the real gateway SDK adapters: streamed generate
 * replies (text, tool call, stop reason, usage) must accumulate through the SDK stream helpers,
 * and scripted error statuses must reject with an error carrying that status.
 */
import type { Logger } from '@magnet/service-kit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GenerateDeps } from '../../../../services/model-gateway/src/generate.js';
import type {
  ProviderAuth,
  ProviderRequest,
} from '../../../../services/model-gateway/src/providers/types.js';
import { stubAdapters } from './model-e2e-gateway-harness.js';
import { startStubProvider, startStubVault } from './model-e2e-stub-harness.js';
import type { ProviderName, StubProvider, StubVault } from './model-e2e-stub-harness.js';

const API_KEY = 'sk-stub-test';
const auth: ProviderAuth = { kind: 'api_key', apiKey: API_KEY };
const silent = { warn: () => undefined } as unknown as Logger;

const request = (model: string): ProviderRequest => ({
  model,
  system: 's',
  context: '',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  maxTokens: 16,
  prefixHash: 'h',
  taskId: 't',
});

interface Case {
  provider: ProviderName;
  model: string;
  /** inputTokens the adapter reports for a script with inputTokens 7 and cacheReadTokens 2. */
  inputTokens: number;
}

// Anthropic input_tokens exclude cached tokens and the adapter adds them back (7 + 2); Chat
// Completions prompt_tokens already include them.
const CASES: Case[] = [
  { provider: 'anthropic', model: 'claude-stub', inputTokens: 9 },
  { provider: 'openai', model: 'gpt-stub', inputTokens: 7 },
  { provider: 'openrouter', model: 'stub/model', inputTokens: 7 },
  { provider: 'gemini', model: 'gemini-stub', inputTokens: 7 },
];

let provider: StubProvider;
let adapters: GenerateDeps['adapters'];

beforeAll(async () => {
  provider = await startStubProvider();
  // The very wiring the e2e suites use, so a wire-format slip fails here first.
  adapters = stubAdapters(provider, silent);
});

afterAll(async () => {
  await provider.close();
});

beforeEach(() => {
  provider.reset();
});

describe.each(CASES)(
  'stub provider streaming ($provider)',
  ({ provider: p, model, inputTokens }) => {
    it('streams a scripted text reply the SDK accumulates', async () => {
      provider.script(p, { text: 'hi', inputTokens: 7, outputTokens: 3, cacheReadTokens: 2 });
      const reply = await adapters[p].generate(auth, request(model));
      expect(reply.content).toEqual([{ type: 'text', text: 'hi' }]);
      expect(reply.stopReason).toBe('end_turn');
      expect(reply.usage).toMatchObject({ inputTokens, outputTokens: 3, cacheReadTokens: 2 });
    });

    it('streams a scripted tool call', async () => {
      provider.script(p, { toolCall: { id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' } });
      const reply = await adapters[p].generate(auth, request(model));
      expect(reply.content).toEqual([
        { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } },
      ]);
      expect(reply.stopReason).toBe('tool_use');
    });

    it('answers the default text and usage when nothing is scripted', async () => {
      const reply = await adapters[p].generate(auth, request(model));
      expect(reply.content).toEqual([{ type: 'text', text: `stub reply from ${p}` }]);
      expect(reply.stopReason).toBe('end_turn');
      expect(reply.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 });
    });

    it('rejects a scripted error status with an error carrying that status', async () => {
      provider.script(p, { status: 500 });
      await expect(adapters[p].generate(auth, request(model))).rejects.toMatchObject({
        status: 500,
      });
      expect(provider.calls(p, 'generate').map((c) => c.status)).toEqual([500]);
    });

    it('records the generate request with the requested model and key', async () => {
      await adapters[p].generate(auth, request(model));
      const calls = provider.calls(p, 'generate');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        provider: p,
        kind: 'generate',
        method: 'POST',
        status: 200,
      });
      expect(calls[0]?.apiKey).toBe(API_KEY);
      expect((calls[0]?.body as { model?: unknown }).model).toBe(model);
    });
  },
);

describe('stub vault check-and-set (KV v2)', () => {
  let vault: StubVault;
  beforeAll(async () => {
    vault = await startStubVault();
  });
  afterAll(async () => {
    await vault.close();
  });

  const kv = (path: string, method: string, body?: object): Promise<Response> =>
    fetch(`${vault.url}/v1/secret/data/${path}`, {
      method,
      headers: { 'x-vault-token': vault.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const versionOf = async (path: string): Promise<unknown> =>
    ((await (await kv(path, 'GET')).json()) as { data: { metadata: { version: unknown } } }).data
      .metadata.version;

  it('reads version 2 after two writes', async () => {
    expect((await kv('cas/two', 'POST', { data: { n: 1 } })).status).toBe(200);
    const second = await kv('cas/two', 'POST', { options: { cas: 1 }, data: { n: 2 } });
    expect(await second.json()).toEqual({ data: { version: 2 } });
    expect(await versionOf('cas/two')).toBe(2);
  });

  it('answers 400 and stores nothing when cas does not match', async () => {
    await kv('cas/stale', 'POST', { data: { n: 1 } });
    const res = await kv('cas/stale', 'POST', { options: { cas: 0 }, data: { n: 2 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
    expect(vault.secrets.get('cas/stale')).toEqual({ n: 1 });
    expect(await versionOf('cas/stale')).toBe(1);
  });

  it('accepts cas 0 for a path with no secret', async () => {
    const res = await kv('cas/new', 'POST', { options: { cas: 0 }, data: { n: 1 } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { version: 1 } });
    expect(vault.secrets.get('cas/new')).toEqual({ n: 1 });
  });
});
