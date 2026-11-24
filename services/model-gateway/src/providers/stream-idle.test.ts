import { createServer } from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anthropicClientOptions, createAnthropicAdapter } from './anthropic.js';
import type { AnthropicClient } from './anthropic.js';
import { StreamStalledError, watchIdle } from './stream-idle.js';

const IDLE = 1000;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(closers.splice(0).map((close) => close()));
});

function fake() {
  const handlers: (() => void)[] = [];
  const abort = vi.fn();
  const on = vi.fn((_e: string, fn: () => void) => handlers.push(fn));
  return { stream: { on, abort }, abort, emit: () => handlers.forEach((h) => h()) };
}

describe('watchIdle', () => {
  it('aborts after idleMs with no events and reports stalled', () => {
    vi.useFakeTimers();
    const f = fake();
    const w = watchIdle(f.stream, ['a'], IDLE);
    expect(w.stalled()).toBe(false);
    vi.advanceTimersByTime(IDLE);
    expect(f.abort).toHaveBeenCalledTimes(1);
    expect(w.stalled()).toBe(true);
  });

  it('resets the timer on an event', () => {
    vi.useFakeTimers();
    const f = fake();
    watchIdle(f.stream, ['a'], IDLE);
    vi.advanceTimersByTime(IDLE - 1);
    f.emit();
    vi.advanceTimersByTime(IDLE - 1);
    expect(f.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(f.abort).toHaveBeenCalledTimes(1);
  });

  it('touch (bytes only) keeps the byte timer alive until the content ceiling, then no_content', () => {
    vi.useFakeTimers();
    const f = fake();
    const w = watchIdle(f.stream, ['a'], { idleMs: IDLE, contentMs: IDLE * 3 });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(IDLE - 1);
      w.touch();
    }
    expect(f.abort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(IDLE - 1);
    w.touch();
    vi.advanceTimersByTime(3);
    expect(f.abort).toHaveBeenCalledTimes(1);
    expect(w.details()).toEqual({
      reason: 'no_content',
      msSinceLastByte: 3,
      msSinceLastContent: IDLE * 3,
      elapsedMs: IDLE * 3,
    });
  });

  it('reports no_bytes with timing when nothing arrives', () => {
    vi.useFakeTimers();
    const f = fake();
    const w = watchIdle(f.stream, ['a'], { idleMs: IDLE, contentMs: IDLE * 3 });
    vi.advanceTimersByTime(IDLE);
    expect(w.details()).toEqual({
      reason: 'no_bytes',
      msSinceLastByte: IDLE,
      msSinceLastContent: IDLE,
      elapsedMs: IDLE,
    });
    vi.advanceTimersByTime(IDLE * 5);
    expect(f.abort).toHaveBeenCalledTimes(1);
  });

  it('a content event resets the content ceiling', () => {
    vi.useFakeTimers();
    const f = fake();
    const w = watchIdle(f.stream, ['a'], { idleMs: IDLE, contentMs: IDLE * 3 });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(IDLE - 1);
      w.touch();
    }
    vi.advanceTimersByTime(IDLE - 1);
    f.emit();
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(IDLE - 1);
      w.touch();
    }
    expect(f.abort).not.toHaveBeenCalled();
  });

  it('stop prevents the abort', () => {
    vi.useFakeTimers();
    const f = fake();
    const w = watchIdle(f.stream, ['a'], IDLE);
    w.stop();
    vi.advanceTimersByTime(IDLE * 2);
    expect(f.abort).not.toHaveBeenCalled();
    expect(w.stalled()).toBe(false);
  });
});

describe('real Anthropic SDK stall', () => {
  it('fails with StreamStalledError when the stream goes quiet', async () => {
    const start = {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    };
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'text/event-stream');
        res.write(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`);
      });
    });
    const listening = await listenEphemeral(server);
    closers.push(async () => {
      server.closeAllConnections();
      await listening.close();
    });
    const adapter = createAnthropicAdapter({
      createClient: () =>
        new Anthropic({
          maxRetries: 0,
          baseURL: listening.url,
          apiKey: 'k',
        }) as unknown as AnthropicClient,
      idleTimeoutMs: 50,
    });
    await expect(
      adapter.generate(
        { kind: 'api_key', apiKey: 'k' },
        {
          model: 'm',
          system: 's',
          context: '',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          maxTokens: 16,
          prefixHash: 'h',
          taskId: 't',
        },
      ),
    ).rejects.toBeInstanceOf(StreamStalledError);
  });
});

const auth = { kind: 'api_key', apiKey: 'k' } as const;
const request = {
  model: 'm',
  system: 's',
  context: '',
  messages: [{ role: 'user' as const, content: 'hi' }],
  tools: [],
  maxTokens: 16,
  prefixHash: 'h',
  taskId: 'task-7',
};

describe('byte-level liveness (real Anthropic SDK, stubbed fetch)', () => {
  const enc = new TextEncoder();
  const sse = (type: string, data: object) =>
    enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const ping = sse('ping', {});
  const message = {
    id: 'm',
    type: 'message',
    role: 'assistant',
    model: 'm',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 0 },
  };

  function pingingAdapter(opts: { idle: number; content: number }) {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => ctl.error(new Error('aborted')));
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    const adapter = createAnthropicAdapter({
      createClient: () =>
        new Anthropic({
          ...anthropicClientOptions(auth),
          baseURL: 'http://stub.invalid',
        }) as unknown as AnthropicClient,
      idleTimeoutMs: opts.idle,
      contentTimeoutMs: opts.content,
    });
    return { ctl, adapter };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('does not stall a stream that only pings, then completes', async () => {
    vi.useFakeTimers();
    const { ctl, adapter } = pingingAdapter({ idle: 100, content: 10_000 });
    const result = adapter.generate(auth, request);
    for (let i = 0; i < 10; i++) {
      ctl.enqueue(ping);
      await vi.advanceTimersByTimeAsync(60);
    }
    ctl.enqueue(sse('message_start', { message }));
    ctl.enqueue(
      sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }),
    );
    ctl.enqueue(sse('message_stop', {}));
    ctl.close();
    await expect(result).resolves.toMatchObject({ stopReason: 'end_turn' });
  });

  it('fails no_bytes with the task id once pings stop', async () => {
    vi.useFakeTimers();
    const { ctl, adapter } = pingingAdapter({ idle: 100, content: 10_000 });
    const result = expect(adapter.generate(auth, request)).rejects.toMatchObject({
      details: { reason: 'no_bytes', taskId: 'task-7' },
    });
    ctl.enqueue(ping);
    await vi.advanceTimersByTimeAsync(150);
    await result;
  });

  it('fails no_content when pings never bring a content event', async () => {
    vi.useFakeTimers();
    const { ctl, adapter } = pingingAdapter({ idle: 100, content: 500 });
    const result = expect(adapter.generate(auth, request)).rejects.toMatchObject({
      details: { reason: 'no_content' },
    });
    for (let i = 0; i < 8; i++) {
      ctl.enqueue(ping);
      await vi.advanceTimersByTimeAsync(60);
    }
    await vi.advanceTimersByTimeAsync(100);
    await result;
  });
});
