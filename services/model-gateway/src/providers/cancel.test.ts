import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anthropicClientOptions, createAnthropicAdapter } from './anthropic.js';
import type { AnthropicClient } from './anthropic.js';
import { createChatgptAdapter } from './openai-chatgpt.js';
import { createOpenAICompatAdapter } from './openai-compat.js';
import type { OaiClient } from './openai-compat.js';
import type { ProviderAuth, ProviderRequest } from './types.js';

const auth: ProviderAuth = { kind: 'api_key', apiKey: 'k' };
const oauth: ProviderAuth = { kind: 'oauth', accessToken: 'at' };
const models = { list: vi.fn(async () => ({})) };

function request(signal: AbortSignal): ProviderRequest {
  return {
    model: 'm',
    system: 'sys',
    context: '',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    maxTokens: 16,
    prefixHash: 'h',
    taskId: '',
    signal,
  };
}

/** A fake SDK stream that never ends on its own; `abort()` rejects it like the SDK does. */
function pendingStream() {
  let rejectFinal: (e: unknown) => void = () => undefined;
  const final = new Promise<never>((_, rej) => {
    rejectFinal = rej;
  });
  const abort = vi.fn(() => rejectFinal(new Error('Request was aborted.')));
  return { final, abort, on: vi.fn() };
}

/** A fetch whose SSE body stays open until the request's signal aborts it. */
function hangingFetch() {
  const upstream = { aborted: false };
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
    init?.signal?.addEventListener('abort', () => {
      upstream.aborted = true;
      ctl.error(new Error('aborted'));
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  return { fetchMock, upstream };
}

/** Let pending fetch/stream setup run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('provider adapters honour the request signal (#880)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('anthropic: aborts the stream mid-call when the signal fires', async () => {
    const s = pendingStream();
    const a = createAnthropicAdapter({
      createClient: () => ({
        messages: { stream: () => ({ finalMessage: () => s.final, on: s.on, abort: s.abort }) },
        models,
      }),
    });
    const ctl = new AbortController();
    const result = a.generate(auth, request(ctl.signal));
    ctl.abort();
    await expect(result).rejects.toThrow();
    expect(s.abort).toHaveBeenCalledTimes(1);
  });

  it('anthropic: opens no stream when the signal has already fired', async () => {
    const stream = vi.fn();
    const a = createAnthropicAdapter({ createClient: () => ({ messages: { stream }, models }) });
    const ctl = new AbortController();
    ctl.abort();
    await expect(a.generate(auth, request(ctl.signal))).rejects.toThrow();
    expect(stream).not.toHaveBeenCalled();
  });

  it('openai-compat: aborts the stream mid-call when the signal fires', async () => {
    const s = pendingStream();
    const a = createOpenAICompatAdapter({
      flavour: 'openai',
      createClient: () => ({
        chat: {
          completions: {
            stream: () => ({ finalChatCompletion: () => s.final, on: s.on, abort: s.abort }),
          },
        },
        models,
      }),
      logger: { warn: vi.fn() },
    });
    const ctl = new AbortController();
    const result = a.generate(auth, request(ctl.signal));
    ctl.abort();
    await expect(result).rejects.toThrow();
    expect(s.abort).toHaveBeenCalledTimes(1);
  });

  it('openai-compat: opens no stream when the signal has already fired', async () => {
    const stream = vi.fn();
    const a = createOpenAICompatAdapter({
      flavour: 'openrouter',
      createClient: () => ({ chat: { completions: { stream } }, models }),
      logger: { warn: vi.fn() },
    });
    const ctl = new AbortController();
    ctl.abort();
    await expect(a.generate(auth, request(ctl.signal))).rejects.toThrow();
    expect(stream).not.toHaveBeenCalled();
  });

  it('chatgpt: aborts the upstream fetch mid-stream when the signal fires', async () => {
    const { fetchMock, upstream } = hangingFetch();
    const a = createChatgptAdapter({
      baseUrl: 'https://chatgpt.test/backend-api',
      fetch: fetchMock as unknown as typeof fetch,
      logger: { warn: vi.fn() },
    });
    const ctl = new AbortController();
    const result = a.generate(oauth, request(ctl.signal));
    await settle();
    ctl.abort();
    await expect(result).rejects.toThrow();
    expect(upstream.aborted).toBe(true);
  });

  it('chatgpt: makes no request when the signal has already fired', async () => {
    const fetchMock = vi.fn();
    const a = createChatgptAdapter({
      baseUrl: 'https://chatgpt.test/backend-api',
      fetch: fetchMock as unknown as typeof fetch,
      logger: { warn: vi.fn() },
    });
    const ctl = new AbortController();
    ctl.abort();
    await expect(a.generate(oauth, request(ctl.signal))).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('anthropic (real SDK): the cancel aborts the upstream HTTP request mid-stream', async () => {
    const { fetchMock, upstream } = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    const a = createAnthropicAdapter({
      createClient: () =>
        new Anthropic({
          ...anthropicClientOptions(auth),
          baseURL: 'http://stub.invalid',
        }) as unknown as AnthropicClient,
    });
    const ctl = new AbortController();
    const result = a.generate(auth, request(ctl.signal));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctl.abort();
    await expect(result).rejects.toThrow();
    expect(upstream.aborted).toBe(true);
  });

  it('openai (real SDK): the cancel aborts the upstream HTTP request mid-stream', async () => {
    const { fetchMock, upstream } = hangingFetch();
    const a = createOpenAICompatAdapter({
      flavour: 'openai',
      createClient: (apiKey) =>
        new OpenAI({
          apiKey,
          baseURL: 'http://stub.invalid',
          maxRetries: 0,
          fetch: fetchMock as unknown as typeof fetch,
        }) as unknown as OaiClient,
      logger: { warn: vi.fn() },
    });
    const ctl = new AbortController();
    const result = a.generate(auth, request(ctl.signal));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctl.abort();
    await expect(result).rejects.toThrow();
    expect(upstream.aborted).toBe(true);
  });
});
