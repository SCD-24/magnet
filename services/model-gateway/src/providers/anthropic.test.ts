import { describe, expect, it, vi } from 'vitest';
import {
  MAGNET_IDENTITY_LINE,
  anthropicClientOptions,
  buildAnthropicParams,
  createAnthropicAdapter,
} from './anthropic.js';
import type { AnthropicClient, AnthropicParams, AnthropicReply } from './anthropic.js';
import { StreamStalledError } from './stream-idle.js';
import { IMAGE_OMITTED_TEXT, MAX_IMAGE_BASE64_CHARS } from './types.js';
import type { ProviderAuth, ProviderRequest } from './types.js';

const auth: ProviderAuth = { kind: 'api_key', apiKey: 'k' };
const models = { list: vi.fn(async () => ({})) };

const tool = { name: 't', description: 'd', input_schema: { type: 'object' as const } };

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: 'm',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [tool],
    maxTokens: 10,
    prefixHash: 'h',
    taskId: '',
    ...over,
  };
}

describe('buildAnthropicParams', () => {
  const hour = { type: 'ephemeral', ttl: '1h' };
  const five = { type: 'ephemeral' };
  const tiers = { stable: '1h', conversation: '5m' } as const;

  it('puts the long ttl on system and context, the short one on the last message', () => {
    const p = buildAnthropicParams(req({ context: 'ctx' }), tiers);
    expect(p.system).toEqual([
      { type: 'text', text: 'sys', cache_control: hour },
      { type: 'text', text: 'ctx', cache_control: hour },
    ]);
    expect(p.messages[0]?.content).toEqual([{ type: 'text', text: 'hi', cache_control: five }]);
    expect(p.tools?.[0]).not.toHaveProperty('cache_control');
  });

  it('puts the long ttl on system alone when there is no context block', () => {
    const p = buildAnthropicParams(req(), tiers);
    expect(p.system).toEqual([{ type: 'text', text: 'sys', cache_control: hour }]);
    expect(p.messages[0]?.content).toEqual([{ type: 'text', text: 'hi', cache_control: five }]);
  });

  it('uses one ttl for every breakpoint when given a single ttl', () => {
    const p = buildAnthropicParams(req({ context: 'ctx' }), '1h');
    expect(p.system?.[0]?.cache_control).toEqual(hour);
    expect(p.system?.[1]?.cache_control).toEqual(hour);
    expect(JSON.stringify(p.messages)).toContain('"ttl":"1h"');
  });

  it('never puts a longer ttl after a shorter one', () => {
    const p = buildAnthropicParams(req({ context: 'ctx' }), {
      stable: '5m',
      conversation: '1h',
    });
    expect(p.system?.[0]?.cache_control).toEqual(hour);
    expect(p.system?.[1]?.cache_control).toEqual(hour);
  });

  it('moves the breakpoint to the last tool when system is empty', () => {
    const p = buildAnthropicParams(
      req({ system: '', tools: [tool, { ...tool, name: 'u' }] }),
      tiers,
    );
    expect(p.system).toBeUndefined();
    expect(p.tools?.[0]).not.toHaveProperty('cache_control');
    expect(p.tools?.[1]?.cache_control).toEqual(hour);
  });

  it('marks the last block of array content and never exceeds 4 breakpoints', () => {
    const content = [
      { type: 'text' as const, text: 'a' },
      { type: 'tool_result' as const, tool_use_id: 'x', content: 'r', is_error: false },
    ];
    const p = buildAnthropicParams(
      req({ messages: [{ role: 'user', content }], context: 'c' }),
      tiers,
      'oauth',
    );
    const blocks = (p.messages[0]?.content ?? []) as { cache_control?: unknown }[];
    expect(blocks[0]).not.toHaveProperty('cache_control');
    expect(blocks[1]).toHaveProperty('cache_control', five);
    expect(JSON.stringify(p).split('cache_control').length - 1).toBeLessThanOrEqual(4);
  });

  it('marks every tool eager_input_streaming, with or without a cache breakpoint on it', () => {
    const tools = [tool, { ...tool, name: 'u' }];
    for (const r of [req({ tools }), req({ system: '', tools })]) {
      const p = buildAnthropicParams(r, tiers);
      expect(p.tools).toHaveLength(2);
      for (const t of p.tools ?? []) {
        expect(t).toHaveProperty('eager_input_streaming', true);
      }
    }
  });
});

describe('Magnet identity block (oauth)', () => {
  const oauth: ProviderAuth = { kind: 'oauth', accessToken: 't' };
  const magnet = {
    type: 'text',
    text: "You are Claude Code, Anthropic's official CLI for Claude.",
  };
  const breakpoints = (p: AnthropicParams) => JSON.stringify(p).split('cache_control').length - 1;

  it('names the caller as Magnet in one exported constant', () => {
    expect(MAGNET_IDENTITY_LINE).toBe(magnet.text);
  });

  it('prepends the uncached Magnet block before system and context', () => {
    const p = buildAnthropicParams(req({ context: 'ctx' }), '5m', 'oauth');
    expect(p.system).toEqual([
      magnet,
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'ctx', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('leaves api-key output identical to the default', () => {
    const r = req({ context: 'ctx' });
    expect(buildAnthropicParams(r, '5m', 'api_key')).toEqual(buildAnthropicParams(r, '5m'));
    expect(JSON.stringify(buildAnthropicParams(r, '5m', 'api_key'))).not.toContain('Magnet');
  });

  it('uses the same number of cache breakpoints in both modes', () => {
    const withTools = req({ context: 'ctx', tools: [tool, { ...tool, name: 'u' }] });
    const noSystem = req({ system: '', tools: [tool, { ...tool, name: 'u' }] });
    for (const r of [withTools, noSystem]) {
      expect(breakpoints(buildAnthropicParams(r, '5m', 'oauth'))).toBe(
        breakpoints(buildAnthropicParams(r, '5m')),
      );
    }
  });

  it('is the only system block when system and context are empty', () => {
    const p = buildAnthropicParams(req({ system: '', context: '' }), '5m', 'oauth');
    expect(p.system).toEqual([magnet]);
    expect(p.tools?.[0]).toHaveProperty('cache_control');
  });

  it('is applied through the adapter for oauth only', async () => {
    const stream = vi.fn<(p: AnthropicParams) => ReturnType<AnthropicClient['messages']['stream']>>(
      () => ({
        finalMessage: async () => ({ content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
        on: vi.fn(),
        abort: vi.fn(),
      }),
    );
    const a = createAnthropicAdapter({ createClient: () => ({ messages: { stream }, models }) });
    await a.generate(oauth, req());
    await a.generate(auth, req());
    expect(stream.mock.calls[0]?.[0].system?.[0]).toEqual(magnet);
    expect(stream.mock.calls[1]?.[0].system).toEqual([
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
    ]);
  });
});

describe('buildAnthropicParams tool_result images', () => {
  const image = (data: string) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: 'image/png', data },
  });
  const resultReq = (data: string, over: Partial<ProviderRequest> = {}) =>
    req({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'x',
              content: [{ type: 'text', text: 'shot' }, image(data)],
              is_error: false,
            },
          ],
        },
      ],
      ...over,
    });
  const resultContent = (p: AnthropicParams) =>
    ((p.messages[0]?.content ?? []) as { content: unknown }[])[0]?.content;

  it('passes image blocks through inside tool_result content', () => {
    expect(
      resultContent(buildAnthropicParams(resultReq('AAAA', { supportsImages: true }), '5m')),
    ).toEqual([{ type: 'text', text: 'shot' }, image('AAAA')]);
  });

  it('treats an unset supportsImages as text-only (fail closed)', () => {
    const p = buildAnthropicParams(resultReq('AAAA'), '5m');
    expect(resultContent(p)).toEqual([
      { type: 'text', text: 'shot' },
      { type: 'text', text: IMAGE_OMITTED_TEXT },
    ]);
  });

  it('replaces the image with a text placeholder for non-vision models', () => {
    const p = buildAnthropicParams(resultReq('AAAA', { supportsImages: false }), '5m');
    expect(resultContent(p)).toEqual([
      { type: 'text', text: 'shot' },
      { type: 'text', text: IMAGE_OMITTED_TEXT },
    ]);
  });

  it('replaces an oversize image with the placeholder; keeps one at the cap', () => {
    const over = buildAnthropicParams(
      resultReq('A'.repeat(MAX_IMAGE_BASE64_CHARS + 1), { supportsImages: true }),
      '5m',
    );
    expect(resultContent(over)).toEqual([
      { type: 'text', text: 'shot' },
      { type: 'text', text: IMAGE_OMITTED_TEXT },
    ]);
    const atCap = buildAnthropicParams(
      resultReq('A'.repeat(MAX_IMAGE_BASE64_CHARS), { supportsImages: true }),
      '5m',
    );
    expect(JSON.stringify(resultContent(atCap))).toContain('"type":"image"');
  });
});

describe('createAnthropicAdapter', () => {
  it('maps usage with cached tokens included in inputTokens; keeps thinking when effort is set', async () => {
    const reply: AnthropicReply = {
      content: [
        { type: 'thinking', thinking: 'hmm', signature: 'sig' },
        { type: 'redacted_thinking', data: 'enc' },
        { type: 'thinking' },
        { type: 'text', text: 'ok' },
        { type: 'tool_use', id: 'i', name: 'n', input: { a: 1 } },
      ],
      stop_reason: 'tool_use',
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 },
      },
    };
    const stream = vi.fn<
      (p: AnthropicParams) => {
        finalMessage: () => Promise<AnthropicReply>;
        on: () => void;
        abort: () => void;
      }
    >(() => ({ finalMessage: async () => reply, on: vi.fn(), abort: vi.fn() }));
    const adapter = createAnthropicAdapter({
      createClient: () => ({ messages: { stream }, models }),
    });
    const out = await adapter.generate(auth, req({ effort: 'high' }));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(out.usage).toEqual({
      inputTokens: 60,
      outputTokens: 4,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
      cacheWrite1hTokens: 8,
    });
    expect(out.stopReason).toBe('tool_use');
    // A thinking block without a signature cannot go back, so it is dropped.
    expect(out.content).toEqual([
      { type: 'reasoning', text: 'hmm', opaque_state: '{"signature":"sig"}' },
      { type: 'reasoning', text: '', opaque_state: '{"data":"enc"}' },
      { type: 'text', text: 'ok' },
      { type: 'tool_use', id: 'i', name: 'n', input: { a: 1 } },
    ]);
    // Effort unset: a model that thinks by default returns no reasoning, as before effort existed.
    const plain = await adapter.generate(auth, req());
    expect(plain.content.map((b) => b.type)).toEqual(['text', 'tool_use']);
  });

  it('sends the stable ttl on system and the conversation ttl on the last message', async () => {
    const stream = vi.fn<(p: AnthropicParams) => ReturnType<AnthropicClient['messages']['stream']>>(
      () => ({
        finalMessage: async () => ({ content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
        on: vi.fn(),
        abort: vi.fn(),
      }),
    );
    const a = createAnthropicAdapter({
      createClient: () => ({ messages: { stream }, models }),
      cacheTtl: '5m',
      cacheTtlStable: '1h',
    });
    await a.generate(auth, req());
    const sent = stream.mock.calls[0]?.[0];
    expect(sent?.system?.[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(JSON.stringify(sent?.messages)).not.toContain('ttl');
  });

  it('defaults missing cache usage to 0 and keeps SDK error status', async () => {
    const ok = vi.fn(() => ({
      finalMessage: async () => ({ content: [], usage: { input_tokens: 1, output_tokens: 2 } }),
      on: vi.fn(),
      abort: vi.fn(),
    }));
    const a = createAnthropicAdapter({
      createClient: () => ({ messages: { stream: ok }, models }),
    });
    const usage = (await a.generate(auth, req())).usage;
    expect(usage.cacheReadTokens).toBe(0);
    expect(usage).not.toHaveProperty('cacheWrite1hTokens');
    const err = Object.assign(new Error('x'), { status: 503 });
    const bad = createAnthropicAdapter({
      createClient: () => ({
        messages: {
          stream: () => ({
            finalMessage: () => Promise.reject(err),
            on: vi.fn(),
            abort: vi.fn(),
          }),
        },
        models,
      }),
    });
    await expect(bad.generate(auth, req())).rejects.toMatchObject({ status: 503 });
  });

  it('aborts a stalled stream and fails with StreamStalledError', async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    let rejectFinal: (e: unknown) => void = () => undefined;
    const finalMessage = new Promise<AnthropicReply>((_, rej) => {
      rejectFinal = rej;
    });
    abort.mockImplementation(() => rejectFinal(new Error('aborted')));
    const a = createAnthropicAdapter({
      createClient: () => ({
        messages: { stream: () => ({ finalMessage: () => finalMessage, on: vi.fn(), abort }) },
        models,
      }),
      idleTimeoutMs: 100,
    });
    const result = expect(a.generate(auth, req())).rejects.toBeInstanceOf(StreamStalledError);
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(abort).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('verify lists models and propagates the auth error status', async () => {
    const err = Object.assign(new Error('x'), { status: 401 });
    const list = vi.fn().mockRejectedValue(err);
    const a = createAnthropicAdapter({
      createClient: () => ({ messages: { stream: vi.fn() }, models: { list } }),
    });
    await expect(a.verify(auth)).rejects.toMatchObject({ status: 401 });
    list.mockResolvedValue({});
    await expect(a.verify(auth)).resolves.toBeUndefined();
  });
});

describe('anthropicClientOptions', () => {
  it('uses authToken and the oauth beta header for oauth', () => {
    expect(anthropicClientOptions({ kind: 'oauth', accessToken: 't' })).toEqual({
      authToken: 't',
      defaultHeaders: { 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01' },
      maxRetries: 0,
      fetch: expect.any(Function),
    });
  });

  it('sends the api key as X-Api-Key, never as a bearer token, with maxRetries 0', () => {
    expect(anthropicClientOptions(auth)).toEqual({
      apiKey: 'k',
      maxRetries: 0,
      fetch: expect.any(Function),
      defaultHeaders: { 'X-Api-Key': 'k', Authorization: null, 'anthropic-version': '2023-06-01' },
    });
  });
});
