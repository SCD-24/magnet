import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { egressFetch, EgressAbortedError, ResponseTooLargeError } from './egress-client.js';

const KIB = 1024;
let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function stub(size: number): Promise<string> {
  server = createServer((_req, res) => {
    res.statusCode = 200;
    res.end(Buffer.alloc(size, 0x61));
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

describe('egressFetch maxBytes', () => {
  it('returns bodies at or under the cap', async () => {
    const proxy = await stub(10 * KIB);
    const r = await egressFetch(proxy, 't', 'http://x.test/', { maxBytes: 10 * KIB });
    expect(r.body.length).toBe(10 * KIB);
  });

  it('rejects with ResponseTooLargeError when the cap is crossed', async () => {
    const proxy = await stub(64 * KIB);
    const err: unknown = await egressFetch(proxy, 't', 'http://x.test/', {
      maxBytes: 10 * KIB,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
    expect((err as ResponseTooLargeError).reason).toBe('response_too_large');
  });

  it('rejects with EgressAbortedError when the stream breaks after headers', async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100000' });
      res.write(Buffer.alloc(10, 0x61));
      setImmediate(() => res.destroy());
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const proxy = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const err: unknown = await egressFetch(proxy, 't', 'http://x.test/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EgressAbortedError);
    expect((err as EgressAbortedError).reason).toBe('aborted');
  });

  it('defaults the cap to 2 MiB', async () => {
    const proxy = await stub(2 * KIB * KIB + 1);
    const err: unknown = await egressFetch(proxy, 't', 'http://x.test/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResponseTooLargeError);
  });
});
