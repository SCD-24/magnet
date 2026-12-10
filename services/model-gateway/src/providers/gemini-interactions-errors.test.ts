import { describe, expect, it } from 'vitest';
import { StreamStalledError } from './stream-idle.js';
import {
  BASE,
  KEY,
  auth,
  completed,
  errOf,
  ok,
  req,
  setup,
  sse,
  text,
} from './gemini-interactions.test.helpers.js';

describe('gemini interactions adapter: errors', () => {
  const secretBody = JSON.stringify({
    error: { code: 'authentication', message: `bad key ${KEY}` },
  });

  it.each([400, 401, 403, 404, 429, 500, 503])(
    'keeps status %i and never copies the provider text or the key',
    async (status) => {
      const { adapter } = setup(
        () => new Response(secretBody, { status, headers: { 'retry-after': '2' } }),
      );
      const err = await errOf(adapter.generate(auth, req()));
      expect(err.status).toBe(status);
      expect(err.message).toBe(`model provider request failed (HTTP ${String(status)})`);
      expect(JSON.stringify(err)).not.toContain(KEY);
      expect(String(err.stack)).not.toContain(KEY);
    },
  );

  it('exposes Retry-After headers for the gateway retry loop', async () => {
    const { adapter } = setup(
      () => new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
    );
    const err = (await errOf(adapter.generate(auth, req()))) as Error & { headers: Headers };
    expect(err.headers.get('retry-after')).toBe('2');
  });

  it('marks a 400 about the token count as a context-length error', async () => {
    const body = JSON.stringify({
      error: { message: 'The input token count exceeds the maximum' },
    });
    const { adapter } = setup(() => new Response(body, { status: 400 }));
    const err = (await errOf(adapter.generate(auth, req()))) as Error & { code?: string };
    expect(err.code).toBe('context_length_exceeded');
    expect(err.message).not.toContain('token count');
  });

  it('maps an in-stream error event to its HTTP status without the message', async () => {
    const events = [
      ...text(0, 'partial'),
      { event_type: 'error', error: { code: 'service_unavailable', message: `oops ${KEY}` } },
    ];
    const { adapter } = setup(() => ok(sse(events)));
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.status).toBe(503);
    expect(err.message).toBe('model provider stream error');
    expect(JSON.stringify(err)).not.toContain(KEY);
  });

  it('maps a failed interaction to a 500 and an unknown error code to no status', async () => {
    const failed = setup(() => ok(sse([completed({}, 'failed')])));
    expect((await errOf(failed.adapter.generate(auth, req()))).status).toBe(500);
    const odd = setup(() =>
      ok(sse([{ event_type: 'error', error: { code: 'something_new', message: 'm' } }])),
    );
    expect((await errOf(odd.adapter.generate(auth, req()))).status).toBeUndefined();
  });

  it('turns a network failure into a retryable connection error without the cause', async () => {
    const { adapter } = setup(() => {
      throw new TypeError(`fetch failed for key=${KEY}`);
    });
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.name).toBe('APIConnectionError');
    expect(err.status).toBeUndefined();
    expect(err.message).not.toContain(KEY);
    expect((err as { cause?: unknown }).cause).toBeUndefined();
  });

  it('treats a stream that ends before interaction.completed as a dropped connection', async () => {
    const { adapter } = setup(() => ok(sse(text(0, 'cut off'))));
    const err = await errOf(adapter.generate(auth, req()));
    expect(err.name).toBe('APIConnectionError');
  });
});

describe('gemini interactions adapter: abort and stall', () => {
  it('aborts the upstream request when the caller cancels mid-stream', async () => {
    let upstream: AbortSignal | undefined;
    const { adapter } = setup((_url, init) => {
      upstream = init.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init.signal?.addEventListener('abort', () =>
            c.error(new DOMException('x', 'AbortError')),
          );
        },
      });
      return new Response(body, { status: 200 });
    });
    const controller = new AbortController();
    const pending = adapter.generate(auth, req({ signal: controller.signal }));
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(upstream?.aborted).toBe(true);
  });

  it('fails with StreamStalledError when no bytes arrive for the idle limit', async () => {
    const { adapter } = setup((_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          init.signal?.addEventListener('abort', () =>
            c.error(new DOMException('x', 'AbortError')),
          );
        },
      });
      return new Response(body, { status: 200 });
    });
    const err = await errOf(adapter.generate(auth, req()));
    expect(err).toBeInstanceOf(StreamStalledError);
    expect((err as StreamStalledError).details?.reason).toBe('no_bytes');
  });

  it('fails with StreamStalledError when the connection never answers', async () => {
    const { adapter } = setup(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
        }) as unknown as Response,
    );
    const err = await errOf(adapter.generate(auth, req()));
    expect(err).toBeInstanceOf(StreamStalledError);
  });

  it('does not stall while keep-alive comments keep bytes flowing but content ends the call', async () => {
    const { adapter } = setup(() =>
      ok([': ping\n\n', ...(sse([...text(0, 'ok'), completed()]).match(/[\s\S]{1,20}/g) ?? [])]),
    );
    const reply = await adapter.generate(auth, req());
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
  });
});

describe('gemini interactions adapter: verify', () => {
  it('lists models with the key in the header only', async () => {
    const { adapter, calls } = setup(() => new Response('{"models":[]}', { status: 200 }));
    await adapter.verify(auth);
    expect(calls[0]?.url).toBe(`${BASE}/v1beta/models?pageSize=1`);
    expect(calls[0]?.url).not.toContain(KEY);
    expect((calls[0]?.init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
  });

  it.each([400, 401, 403, 500])('rejects with status %i', async (status) => {
    const { adapter } = setup(() => new Response(`{"key":"${KEY}"}`, { status }));
    const err = await errOf(adapter.verify(auth));
    expect(err.status).toBe(status);
    expect(JSON.stringify(err)).not.toContain(KEY);
  });
});
