import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { egressFetch } from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createWebFetchConnector } from './web-fetch.js';

const URL_ = 'http://upstream.test/page';
const PROXY_MS = 150;
const FAST_MS = 1500;
const STATUS_GATEWAY_TIMEOUT = 504;

let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function stubProxy(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

function inputVia(proxy: string): ConnectorInput {
  return {
    toolRef: 'web_fetch@1:fetch',
    action: 'fetch',
    arguments: { url: URL_ },
    rawArguments: new Uint8Array(),
    method: 'GET',
    destination: URL_,
    credentialHandle: '',
    executionToken: 'tok',
    egressFetch: (url, init) => egressFetch(proxy, 'tok', url, init),
  };
}

describe('web_fetch reports the proxy budget expiry, not the client abort', () => {
  it('maps a slow response answered with a 504 upstream_timeout reason', async () => {
    const proxy = await stubProxy((_req, res) => {
      setTimeout(() => {
        res.writeHead(STATUS_GATEWAY_TIMEOUT, { 'content-type': 'application/json' });
        res.end('{"reason":"upstream_timeout"}');
      }, PROXY_MS);
    });
    const started = Date.now();
    const out = await createWebFetchConnector({ proxyTimeoutMs: PROXY_MS }).execute(
      inputVia(proxy),
    );
    expect(out).toEqual({ error: 'upstream_timeout' });
    expect(Date.now() - started).toBeLessThan(FAST_MS);
  });

  it('maps a body the proxy aborted mid-stream to upstream_timeout', async () => {
    const proxy = await stubProxy((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100000' });
      res.write(Buffer.alloc(10, 0x61));
      setTimeout(() => res.destroy(), PROXY_MS);
    });
    const started = Date.now();
    const out = await createWebFetchConnector({ proxyTimeoutMs: PROXY_MS }).execute(
      inputVia(proxy),
    );
    expect(out).toEqual({ error: 'upstream_timeout' });
    expect(Date.now() - started).toBeLessThan(FAST_MS);
  });

  it('control: a proxy that never answers ends with the caller timeout', async () => {
    const proxy = await stubProxy(() => undefined);
    // The floor is proxy + 2 s, so this really waits ~2.05 s.
    const out = await createWebFetchConnector({
      proxyTimeoutMs: 50,
      totalTimeoutMs: 2100,
    }).execute(inputVia(proxy));
    expect(out).toEqual({ error: 'timeout' });
  }, 10_000);
});
