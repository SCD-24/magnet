import { createServer } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { egressFetch, EgressAbortedError, ResponseTooLargeError } from './egress-client.js';

const KIB = 1024;
let closeServer: (() => Promise<void>) | undefined;

afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
});

async function stub(size: number): Promise<string> {
  const listening = await listenEphemeral(
    createServer((_req, res) => {
      res.statusCode = 200;
      res.end(Buffer.alloc(size, 0x61));
    }),
  );
  closeServer = listening.close;
  return listening.url;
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
    const listening = await listenEphemeral(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-length': '100000' });
        res.write(Buffer.alloc(10, 0x61));
        setImmediate(() => res.destroy());
      }),
    );
    closeServer = listening.close;
    const proxy = listening.url;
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
