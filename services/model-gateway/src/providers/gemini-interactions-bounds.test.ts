import { describe, expect, it } from 'vitest';
import { MAX_ERROR_BODY_BYTES } from './gemini-interactions.js';
import { MAX_TOKEN_COUNT } from './gemini-interactions-stream.js';
import {
  auth,
  completed,
  errOf,
  ok,
  req,
  setup,
  sse,
  text,
} from './gemini-interactions.test.helpers.js';

const usageOf = async (usage: Record<string, unknown>) => {
  const { adapter } = setup(() => ok(sse([...text(0, 'x'), completed(usage)])));
  return (await adapter.generate(auth, req())).usage;
};

describe('gemini interactions adapter: usage bounds', () => {
  it.each([
    ['negative', -5],
    ['fractional', 2.5],
    ['NaN-like string', 'NaN'],
    ['a string number', '12'],
    ['null', null],
    ['beyond the safe integer range', 1e308],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 2],
  ])('counts a %s token field as 0', async (_label, bad) => {
    const usage = await usageOf({
      total_input_tokens: bad,
      total_output_tokens: bad,
      total_thought_tokens: bad,
      total_cached_tokens: bad,
    });
    expect(usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it('clamps an absurd but integral count to the cap', async () => {
    const usage = await usageOf({
      total_input_tokens: 4_000_000_000,
      total_output_tokens: Number.MAX_SAFE_INTEGER,
      total_cached_tokens: 4_000_000_000,
    });
    expect(usage.inputTokens).toBe(MAX_TOKEN_COUNT);
    expect(usage.outputTokens).toBe(MAX_TOKEN_COUNT);
    expect(usage.cacheReadTokens).toBe(MAX_TOKEN_COUNT);
    expect(Number.isFinite(usage.outputTokens)).toBe(true);
  });

  it('caps output plus thought tokens together', async () => {
    const usage = await usageOf({
      total_output_tokens: MAX_TOKEN_COUNT,
      total_thought_tokens: MAX_TOKEN_COUNT,
    });
    expect(usage.outputTokens).toBe(MAX_TOKEN_COUNT);
  });

  it('keeps valid counts exactly', async () => {
    const usage = await usageOf({
      total_input_tokens: 1000,
      total_output_tokens: 20,
      total_thought_tokens: 5,
      total_cached_tokens: 400,
    });
    expect(usage).toEqual({
      inputTokens: 1000,
      outputTokens: 25,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    });
  });
});

/** A body that yields `chunk`-byte pieces forever and records how much was pulled and cancelled. */
function endlessBody(chunk: number, prefix = '') {
  const state = { pulled: 0, cancelled: false };
  const enc = new TextEncoder();
  const first = enc.encode(prefix);
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const part = sent ? new Uint8Array(chunk).fill(0x61) : first;
      sent = true;
      state.pulled += part.byteLength;
      c.enqueue(part);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
}

describe('gemini interactions adapter: error body bound', () => {
  it('reads at most the cap from an endless error body, then cancels it', async () => {
    const { body, state } = endlessBody(1024);
    const { adapter } = setup(() => new Response(body, { status: 400 }));
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.status).toBe(400);
    expect(state.cancelled).toBe(true);
    // the stream machinery may read a few chunks ahead, but never an unbounded amount
    expect(state.pulled).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 4 * 1024);
  });

  it('still recognises a context-length message inside the cap', async () => {
    const body = JSON.stringify({ error: { message: 'input token count exceeds the maximum' } });
    const { adapter } = setup(() => new Response(body, { status: 413 }));
    const err = (await errOf(adapter.generate(auth, req()))) as Error & {
      code?: string;
      status?: number;
    };
    expect(err.code).toBe('context_length_exceeded');
  });

  it('ignores a context-length message past the cap', async () => {
    const pad = 'a'.repeat(MAX_ERROR_BODY_BYTES + 100);
    const { adapter } = setup(() => new Response(pad + ' token count', { status: 400 }));
    const err = (await errOf(adapter.generate(auth, req()))) as Error & {
      code?: string;
      status?: number;
    };
    expect(err.code).toBeUndefined();
    expect(err.status).toBe(400);
  });

  it('treats an unreadable error body as no text', async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error('boom'));
      },
    });
    const { adapter } = setup(() => new Response(body, { status: 400 }));
    const err = (await errOf(adapter.generate(auth, req()))) as Error & {
      code?: string;
      status?: number;
    };
    expect(err.status).toBe(400);
    expect(err.code).toBeUndefined();
  });
});

describe('gemini interactions adapter: response size bound', () => {
  it('stops a stream of many small events past the total cap and cancels the download', async () => {
    const event = sse([{ event_type: 'step.start', index: 9, step: { type: 'model_output' } }]);
    const state = { cancelled: false, pulled: 0 };
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        const part = enc.encode(event);
        state.pulled += part.byteLength;
        c.enqueue(part);
      },
      cancel() {
        state.cancelled = true;
      },
    });
    const { adapter } = setup(() => new Response(body, { status: 200 }), {
      maxResponseBytes: 10_000,
      idleTimeoutMs: 5000,
    });
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.message).toBe('model provider response too large');
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(10_000 + 64 * 1024);
  });

  it('accepts a reply right under the cap', async () => {
    const body = sse([...text(0, 'ok'), completed({ total_input_tokens: 1 })]);
    const { adapter } = setup(() => ok(body), {
      maxResponseBytes: new TextEncoder().encode(body).byteLength,
    });
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
  });

  it('refuses a reply one byte over the cap', async () => {
    const body = sse([...text(0, 'ok'), completed()]);
    const { adapter } = setup(() => ok(body), {
      maxResponseBytes: new TextEncoder().encode(body).byteLength - 1,
    });
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.message).toBe('model provider response too large');
  });
});
