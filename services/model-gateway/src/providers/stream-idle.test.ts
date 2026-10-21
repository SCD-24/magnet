import { createServer } from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAnthropicAdapter } from './anthropic.js';
import type { AnthropicClient } from './anthropic.js';
import { StreamStalledError, watchIdle } from './stream-idle.js';

const IDLE = 1000;
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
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
