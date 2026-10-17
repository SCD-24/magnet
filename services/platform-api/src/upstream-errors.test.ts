import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isUpstreamUnavailable, sendUpstreamError, upstreamStatus } from './upstream-errors.js';

let server: Server;
let base: string;
let thrown: unknown;

beforeAll(async () => {
  server = createServer((_req, res) => sendUpstreamError(res, thrown, 'registry_unavailable'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => {
  server.close();
});

describe('upstreamStatus', () => {
  it.each([
    [new ConnectError('x', Code.Unavailable), 503],
    [new ConnectError('x', Code.DeadlineExceeded), 503],
    [new ConnectError('x', Code.Internal), 502],
    [new ConnectError('x', Code.Unknown), 502],
    [new Error('plain'), 502],
    ['string', 502],
  ])('maps %s to %s', (err, status) => {
    expect(upstreamStatus(err)).toBe(status);
    expect(isUpstreamUnavailable(err)).toBe(status === 503);
  });
});

describe('sendUpstreamError', () => {
  it.each([
    [new ConnectError('x', Code.Unavailable), 503, '5'],
    [new ConnectError('x', Code.DeadlineExceeded), 503, '5'],
    [new ConnectError('x', Code.Internal), 502, null],
    [new Error('plain'), 502, null],
  ])('answers %s with %s and Retry-After %s, keeping the code', async (err, status, retry) => {
    thrown = err;
    const res = await fetch(base);
    expect(res.status).toBe(status);
    expect(res.headers.get('retry-after')).toBe(retry);
    expect(await res.json()).toEqual({
      code: 'registry_unavailable',
      message: 'registry unavailable',
    });
  });
});
