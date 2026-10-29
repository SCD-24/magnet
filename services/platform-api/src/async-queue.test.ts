import { createClient, createRouterTransport } from '@connectrpc/connect';
import { Computer } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { AsyncQueue } from './async-queue.js';

describe('AsyncQueue', () => {
  it('throw() closes the queue, releases a pending waiter, and rejects with the error', async () => {
    const queue = new AsyncQueue<{ n: number }>();
    const it = queue[Symbol.asyncIterator]();
    const pending = it.next();
    const boom = new Error('boom');
    await expect(it.throw?.(boom)).rejects.toBe(boom);
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    queue.push({ n: 1 });
    await expect(it.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it('is accepted as a connect client request stream (needs throw())', async () => {
    const transport = createRouterTransport(({ service }) => {
      service(Computer, {
        async *openStream(requests) {
          for await (const req of requests)
            yield { data: new TextEncoder().encode(req.controlToken) };
        },
      });
    });
    const queue = new AsyncQueue<{ controlToken: string }>();
    queue.push({ controlToken: 'x' });
    queue.close();
    const frames: string[] = [];
    for await (const f of createClient(Computer, transport).openStream(queue)) {
      frames.push(new TextDecoder().decode(f.data));
    }
    expect(frames).toEqual(['x']);
  });
});
