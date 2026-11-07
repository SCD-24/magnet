import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  egressFetch,
  EgressAbortedError,
  EgressTimeoutError,
  ResponseTooLargeError,
} from '../egress-client.js';
import type { ConnectorInput } from '../executor.js';
import { createHttpConnector } from './http.js';

const TOKEN = 'tok-1';
const DEST = 'http://api.example.test/v1/items?x=1';
const STATUS_FORBIDDEN = 403;
const STATUS_OK = 200;
const CLOSED_PORT = 1;

let closeServer: (() => Promise<void>) | undefined;
let seen: { url?: string; method?: string; headers: IncomingHttpHeaders; body: Buffer };

afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
});

async function stub(status: number, body: string): Promise<number> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen = {
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      res.statusCode = status;
      res.end(body);
    });
  });
  const listening = await listenEphemeral(server);
  closeServer = listening.close;
  return listening.port;
}

function inputFor(port: number, method: 'GET' | 'POST', raw = ''): ConnectorInput {
  return {
    toolRef: 'http@1:call',
    action: 'call',
    arguments: {},
    rawArguments: new TextEncoder().encode(raw),
    requestBody: new Uint8Array(),
    method,
    destination: DEST,
    credentialHandle: '',
    executionToken: TOKEN,
    egressFetch: (url, init) => egressFetch(`http://127.0.0.1:${port}`, TOKEN, url, init),
  };
}

async function rejection(p: Promise<unknown>): Promise<ConnectError> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e);
  }
  throw new Error('expected rejection');
}

describe('http connector', () => {
  it('POSTs the raw argument bytes to the destination via the proxy', async () => {
    const port = await stub(STATUS_OK, 'pong');
    const raw = '{ "b":  2,\n"a":1 }';
    const out = await createHttpConnector().execute(inputFor(port, 'POST', raw));
    expect(out).toEqual({ status: STATUS_OK, body: 'pong' });
    expect(seen.url).toBe(DEST);
    expect(seen.method).toBe('POST');
    expect(seen.body.toString()).toBe(raw);
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.headers['x-execution-token']).toBe(TOKEN);
  });

  it('GETs without a body', async () => {
    const port = await stub(STATUS_OK, 'x');
    await createHttpConnector().execute(inputFor(port, 'GET', '{"ignored":1}'));
    expect(seen.method).toBe('GET');
    expect(seen.body.length).toBe(0);
  });

  it('maps a 403 reason to PermissionDenied', async () => {
    const port = await stub(STATUS_FORBIDDEN, '{"reason":"host_not_allowed"}');
    const err = await rejection(createHttpConnector().execute(inputFor(port, 'GET')));
    expect(err.code).toBe(Code.PermissionDenied);
    expect(err.rawMessage).toBe('egress_host_not_allowed');
  });

  it('maps an unparseable 403 to egress_denied', async () => {
    const port = await stub(STATUS_FORBIDDEN, 'nope');
    const err = await rejection(createHttpConnector().execute(inputFor(port, 'GET')));
    expect(err.code).toBe(Code.PermissionDenied);
    expect(err.rawMessage).toBe('egress_denied');
  });

  it('passes other statuses through as data', async () => {
    const port = await stub(500, 'boom');
    const out = await createHttpConnector().execute(inputFor(port, 'GET'));
    expect(out).toEqual({ status: 500, body: 'boom' });
  });

  it('still returns a 3 MiB body (no 2 MiB default cap)', async () => {
    const big = 'a'.repeat(3 * 1024 * 1024);
    const port = await stub(STATUS_OK, big);
    const out = (await createHttpConnector().execute(inputFor(port, 'GET'))) as {
      status: number;
      body: string;
    };
    expect(out.status).toBe(STATUS_OK);
    expect(out.body.length).toBe(big.length);
  });

  it('maps typed egress errors explicitly, not to egress_unavailable', async () => {
    const failing = (e: Error): ConnectorInput => ({
      ...inputFor(CLOSED_PORT, 'GET'),
      egressFetch: () => Promise.reject(e),
    });
    const big = await rejection(
      createHttpConnector().execute(failing(new ResponseTooLargeError(1))),
    );
    expect(big.code).toBe(Code.ResourceExhausted);
    expect(big.rawMessage).toBe('egress_response_too_large');
    const slow = await rejection(createHttpConnector().execute(failing(new EgressTimeoutError())));
    expect(slow.code).toBe(Code.DeadlineExceeded);
    expect(slow.rawMessage).toBe('egress_timeout');
    const cut = await rejection(createHttpConnector().execute(failing(new EgressAbortedError())));
    expect(cut.rawMessage).toBe('egress_timeout');
  });

  it('maps a refused proxy connection to Unavailable', async () => {
    const err = await rejection(createHttpConnector().execute(inputFor(CLOSED_PORT, 'GET')));
    expect(err.code).toBe(Code.Unavailable);
    expect(err.rawMessage).toBe('egress_unavailable');
  });
});
