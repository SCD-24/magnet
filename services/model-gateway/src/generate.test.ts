import { Code } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { REFRESH_SKEW_MS } from './call-provider.js';
import {
  BACKOFF_BASE_MS,
  DEFAULT_MAX_TOKENS,
  MAX_RETRIES,
  MAX_TOKENS_CEILING,
} from './generate.js';
import type { GenerateDeps } from './deps.js';
import {
  ID,
  KEY,
  NOW,
  OTHER,
  allKeys,
  apiKey,
  codeOf,
  errOf,
  httpErr,
  lastRequest,
  okReply,
  req,
  setup,
  sub,
} from './generate.test.helpers.js';

describe('Generate', () => {
  it('succeeds with the user key, maps model, defaults max_tokens, logs no prompt/key', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters, lines } = setup(generate);
    const res = await handler(req());
    expect(res).toEqual({
      text: 'Hello world',
      model: 'big',
      provider: 'anthropic',
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      blocks: [
        { block: { case: 'text', value: 'Hello' } },
        { block: { case: 'text', value: ' world' } },
      ],
      stopReason: 'end_turn',
      costUsdMicros: 0n,
      pricingKnown: false,
      fallbackFrom: '',
    });
    expect(adapters.anthropic.generate).toHaveBeenCalledWith(
      { kind: 'api_key', apiKey: KEY },
      expect.objectContaining({
        model: 'big',
        system: 'sys',
        context: '',
        maxTokens: DEFAULT_MAX_TOKENS,
        tools: [],
        messages: [{ role: 'user', content: 'secret prompt' }],
      }),
    );
    expect(lines.join('')).not.toMatch(/secret prompt|sk-ant/);
  });

  it.each([
    ['cached limit below the ceiling', 0, 4096, 4096],
    ['cached limit below the ceiling', 0, 64_000, 64_000],
    ['cached limit above the ceiling', 0, 128_000, MAX_TOKENS_CEILING],
    ['explicit request above the model max', 256, 100, 100],
    ['explicit request, no model max', 256, undefined, 256],
  ])('max_tokens: %s', async (_n, requested, modelMax, expected) => {
    const maxOutputOf = vi.fn(() => modelMax);
    const catalog = {
      list: vi.fn(),
      has: vi.fn(),
      priceOf: vi.fn(() => undefined),
      maxOutputOf,
    } as unknown as GenerateDeps['catalog'];
    const { handler, adapters, lines } = setup(
      vi.fn(async () => okReply),
      allKeys(),
      catalog,
    );
    await handler(req({ maxTokens: requested }));
    expect(lastRequest(adapters.anthropic.generate).maxTokens).toBe(expected);
    expect(maxOutputOf).toHaveBeenCalledWith('anthropic', apiKey(), 'big');
    expect(lines.join('')).toContain(`"maxTokens":${expected}`);
  });

  it('fails provider_not_connected when the user has no connection', async () => {
    const { handler, adapters } = setup(vi.fn(), {});
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_not_connected']);
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
  });

  it('fails provider_needs_reauth when a default provider needs reauth', async () => {
    const creds = { [`${ID}/anthropic`]: sub({ status: 'needs_reauth' }) };
    const { handler, oauth, adapters } = setup(vi.fn(), creds);
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
    expect([oauth.refresh, adapters.anthropic.generate].map((f) => f.mock.calls)).toEqual([[], []]);
  });

  it('chooses the first connected entry of the class list', async () => {
    const creds = { [`${ID}/openai`]: apiKey('sk-openai') };
    const { handler, adapters } = setup(
      vi.fn(async () => okReply),
      creds,
    );
    const res = await handler(req());
    expect([res.provider, res.model]).toEqual(['openai', 'gpt-5']);
    expect(adapters.openai.generate).toHaveBeenCalledTimes(1);
  });

  it('sets supportsImages from the resolved model: true for vision, false for text-only', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler } = setup(generate);
    await handler(req({ provider: 'openai', model: 'gpt-5' }));
    await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    const sent = generate.mock.calls.map(
      (c) => (c as unknown[])[1] as { supportsImages?: boolean },
    );
    expect(sent.map((r) => r.supportsImages)).toEqual([true, false]);
  });

  it('uses the cheap default (and its provider) for TRIAGE', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    const res = await handler(req({ taskClass: TaskClass.TRIAGE }));
    expect([res.provider, res.model]).toEqual(['openai', 'small']);
  });

  it('routes allowlisted explicit models per provider', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const b = await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    expect([b.provider, b.model]).toEqual(['openrouter', 'meta/llama:free']);
    expect(adapters.openrouter.generate).toHaveBeenCalledTimes(1);
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
  });

  it('refuses a pinned model whose provider is not connected', async () => {
    const creds = { [`${ID}/anthropic`]: apiKey() };
    const { handler, adapters } = setup(vi.fn(), creds);
    const err = await errOf(handler(req({ provider: 'openrouter', model: 'meta/llama:free' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_not_connected']);
    expect(adapters.openrouter.generate).not.toHaveBeenCalled();
  });

  it('allows an explicit class default but denies non-allowlisted models', async () => {
    const { handler } = setup(vi.fn(async () => okReply));
    expect((await handler(req({ provider: 'anthropic', model: 'big' }))).model).toBe('big');
    const denied = handler(req({ provider: 'openai', model: 'gpt-evil' }));
    expect(await codeOf(denied)).toBe(Code.PermissionDenied);
  });

  it('accepts a catalogue model that is neither default nor allowlisted', async () => {
    const has = vi.fn(async (_p: string, _c: unknown, m: string) =>
      m === 'claude-new' ? 'yes' : 'no',
    );
    const priceOf = vi.fn(() => undefined);
    const maxOutputOf = vi.fn(() => undefined);
    const catalog = {
      list: vi.fn(),
      has,
      priceOf,
      maxOutputOf,
    } as unknown as GenerateDeps['catalog'];
    const { handler, adapters } = setup(
      vi.fn(async () => okReply),
      allKeys(),
      catalog,
    );
    const res = await handler(req({ provider: 'anthropic', model: 'claude-new' }));
    expect([res.provider, res.model]).toEqual(['anthropic', 'claude-new']);
    expect(has).toHaveBeenCalledWith('anthropic', apiKey(), 'claude-new');
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
    const denied = handler(req({ provider: 'anthropic', model: 'claude-unknown' }));
    expect(await codeOf(denied)).toBe(Code.PermissionDenied);
  });

  it('denies a catalogue-only model when a healthy catalogue lacks it', async () => {
    const has = vi.fn(async () => 'no');
    const priceOf = vi.fn(() => undefined);
    const catalog = { list: vi.fn(), has, priceOf } as unknown as GenerateDeps['catalog'];
    const { handler } = setup(
      vi.fn(async () => okReply),
      allKeys(),
      catalog,
    );
    const err = await errOf(handler(req({ provider: 'openai', model: 'o3' })));
    expect([err.code, err.rawMessage]).toEqual([Code.PermissionDenied, 'model not allowed']);
  });

  it('fails Unavailable, calling no provider, when the catalogue cannot be read', async () => {
    const has = vi.fn(async () => 'unknown');
    const priceOf = vi.fn(() => undefined);
    const catalog = { list: vi.fn(), has, priceOf } as unknown as GenerateDeps['catalog'];
    const { handler, adapters } = setup(
      vi.fn(async () => okReply),
      allKeys(),
      catalog,
    );
    const err = await errOf(handler(req({ provider: 'openai', model: 'o3' })));
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'model catalogue unavailable']);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it("never uses user A's credential for user B", async () => {
    const { handler, adapters, store } = setup(
      vi.fn(async () => okReply),
      allKeys(ID),
    );
    const err = await errOf(handler(req({ userId: OTHER })));
    expect(err.rawMessage).toBe('provider_not_connected');
    expect(adapters.anthropic.generate).not.toHaveBeenCalled();
    const users = store.getConnection.mock.calls.map((c) => c[0]);
    expect(new Set(users)).toEqual(new Set([OTHER]));
  });

  it('reads only the pinned provider for an explicit pair, all providers for a class default', async () => {
    const { handler, store } = setup(vi.fn(async () => okReply));
    await handler(req({ provider: 'openai', model: 'gpt-5' }));
    // The extra read is call-provider's cached re-read of the chosen credential.
    expect(new Set(store.getConnection.mock.calls.map((c) => c[1]))).toEqual(new Set(['openai']));
    store.getConnection.mockClear();
    await handler(req());
    expect(new Set(store.getConnection.mock.calls.map((c) => c[1]))).toEqual(
      new Set(['anthropic', 'openai', 'openrouter', 'gemini']),
    );
  });

  it('makes no Vault read for a half-specified or unknown-provider pair', async () => {
    const { handler, store } = setup(vi.fn());
    expect(await codeOf(handler(req({ provider: 'openai' })))).toBe(Code.InvalidArgument);
    expect(await codeOf(handler(req({ provider: 'acme', model: 'x' })))).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('Q4: rejects the all-zero system user_id before any Vault access', async () => {
    const { handler, store } = setup(vi.fn());
    expect(await codeOf(handler(req({ userId: '0'.repeat(26) })))).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('rejects a non-ULID user_id before any Vault access', async () => {
    const { handler, store } = setup(vi.fn());
    expect(await codeOf(handler(req({ userId: 'nope' })))).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();
  });

  it('reports provider_needs_reauth for a pinned needs_reauth subscription', async () => {
    const creds = { [`${ID}/openai`]: sub({ status: 'needs_reauth' }) };
    const { handler } = setup(vi.fn(), creds);
    const err = await errOf(handler(req({ provider: 'openai', model: 'gpt-5' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
  });

  it('refreshes an expired subscription before calling the chatgpt adapter', async () => {
    const creds = { [`${ID}/openai`]: sub({ expiresAt: NOW + REFRESH_SKEW_MS - 1 }) };
    const { handler, adapters, oauth } = setup(
      vi.fn(async () => okReply),
      creds,
    );
    await handler(req({ provider: 'openai', model: 'gpt-5' }));
    expect(oauth.refresh).toHaveBeenCalledWith(ID, 'openai');
    expect(adapters.chatgpt.generate).toHaveBeenCalledWith(
      { kind: 'oauth', accessToken: 'at-new', accountId: 'acc' },
      expect.anything(),
    );
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('refreshes once and retries when a subscription call returns 401', async () => {
    const creds = { [`${ID}/anthropic`]: sub() };
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, oauth, adapters } = setup(generate, creds);
    await handler(req());
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
  });

  it('rejects half-specified and unknown providers', async () => {
    const { handler } = setup(vi.fn());
    for (const over of [
      { provider: 'openai' },
      { model: 'gpt-5' },
      { provider: 'bogus', model: 'x' },
    ]) {
      expect(await codeOf(handler(req(over)))).toBe(Code.InvalidArgument);
    }
  });

  it('passes context and cache tokens through, never logging context', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      usage: { inputTokens: 100, outputTokens: 2, cacheReadTokens: 60, cacheWriteTokens: 30 },
    }));
    const { handler, lines, adapters } = setup(generate);
    const res = await handler(req({ context: 'private memory fact' }));
    expect(lastRequest(adapters.anthropic.generate).context).toBe('private memory fact');
    expect(lastRequest(adapters.anthropic.generate).prefixHash).toMatch(/^[0-9a-f]{32}$/);
    expect([res.inputTokens, res.cacheReadTokens, res.cacheWriteTokens]).toEqual([100, 60, 30]);
    const logged = lines.join('');
    expect(logged).toContain('"cacheReadTokens":60');
    expect(logged).not.toMatch(/private memory fact|sys"|secret prompt/);
  });

  it('retries 5xx then succeeds', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(503)).mockResolvedValue(okReply);
    const { handler, sleep, adapters } = setup(generate);
    await handler(req());
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(BACKOFF_BASE_MS);
  });

  it('maps exhausted 429 to ResourceExhausted and 5xx to Unavailable', async () => {
    const limited = setup(vi.fn().mockRejectedValue(httpErr(429)));
    expect(await codeOf(limited.handler(req()))).toBe(Code.ResourceExhausted);
    expect(limited.sleep).toHaveBeenCalledTimes(MAX_RETRIES);
    const down = setup(vi.fn().mockRejectedValue(httpErr(500)));
    expect(await codeOf(down.handler(req()))).toBe(Code.Unavailable);
  });

  it('invalidates the cached api key on 401, refetches and retries once', async () => {
    const generate = vi.fn().mockRejectedValueOnce(httpErr(401)).mockResolvedValue(okReply);
    const { handler, store, adapters } = setup(generate);
    await handler(req());
    expect(store.invalidate).toHaveBeenCalledTimes(1);
    expect(store.invalidate).toHaveBeenCalledWith(ID, 'anthropic');
    const fetches = store.getConnection.mock.calls.filter((c) => c[1] === 'anthropic');
    expect(fetches).toHaveLength(3);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
    const again = setup(vi.fn().mockRejectedValue(httpErr(401)));
    expect(await codeOf(again.handler(req()))).toBe(Code.Unauthenticated);
  });

  it('maps a provider 403 to Unauthenticated with a fixed message and no key material', async () => {
    const { handler, adapters, lines } = setup(vi.fn().mockRejectedValue(httpErr(403)));
    const err = await errOf(handler(req()));
    expect(err.code).toBe(Code.Unauthenticated);
    expect(err.rawMessage).toBe('model provider rejected the credential');
    expect(err.rawMessage).not.toMatch(/sk-ant|sk-openai/);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
    expect(lines.join('')).not.toMatch(/sk-ant|sk-openai/);
  });

  it('marks the subscription needs_reauth when a 401 follows a successful refresh', async () => {
    const creds = { [`${ID}/anthropic`]: sub() };
    const { handler, store, oauth } = setup(vi.fn().mockRejectedValue(httpErr(401)), creds);
    expect(await codeOf(handler(req()))).toBe(Code.Unauthenticated);
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
    expect(store.markNeedsReauth).toHaveBeenCalledWith(ID, 'anthropic', 'at-old');
  });

  it('still fails Unauthenticated and logs when marking needs_reauth fails', async () => {
    const creds = { [`${ID}/anthropic`]: sub() };
    const { handler, store, lines } = setup(vi.fn().mockRejectedValue(httpErr(401)), creds);
    store.markNeedsReauth.mockRejectedValue(new Error('vault write failed: HTTP 503'));
    expect(await codeOf(handler(req()))).toBe(Code.Unauthenticated);
    const logged = lines.join('');
    expect(logged).toContain('marking needs_reauth failed');
    expect(logged).toContain('model provider call failed');
    expect(logged).not.toMatch(/at-old|rt"/);
  });

  it('never marks an api key credential needs_reauth on a repeated 401', async () => {
    const { handler, store } = setup(vi.fn().mockRejectedValue(httpErr(401)));
    expect(await codeOf(handler(req()))).toBe(Code.Unauthenticated);
    expect(store.put).not.toHaveBeenCalled();
    expect(store.markNeedsReauth).not.toHaveBeenCalled();
  });

  it('maps a repeated provider 401 to Unauthenticated with a fixed message', async () => {
    const { handler } = setup(vi.fn().mockRejectedValue(httpErr(401)));
    const err = await errOf(handler(req()));
    expect(err.code).toBe(Code.Unauthenticated);
    expect(err.rawMessage).toBe('model provider rejected the credential');
  });
});
