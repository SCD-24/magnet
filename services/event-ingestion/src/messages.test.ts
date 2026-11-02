import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { AuthError, createLogger } from '@magnet/service-kit';
import type { BearerVerifier } from '@magnet/service-kit';
import { AUTH_RETRY_AFTER_SECONDS, createMessagesHandler, extractMentions } from './messages.js';
import {
  listen,
  ORIGIN,
  post,
  threadId,
  users,
  verifyCalls,
  NEW_TOKEN,
} from './messages-harness.js';

const OVERSIZE = 70 * 1024;

const unreachable = new Proxy(
  {},
  {
    get: () => {
      throw new Error('pool must not be used');
    },
  },
) as unknown as pg.Pool;

describe('extractMentions', () => {
  it('dedupes and caps', () => {
    expect(extractMentions('@a @a @b-1')).toEqual(['a', 'b-1']);
    const many = Array.from({ length: 20 }, (_, i) => `@m${i}`).join(' ');
    expect(extractMentions(many)).toHaveLength(10);
  });
  it('treats non-ASCII hyphens as ASCII hyphens, leaves en/em dash alone', () => {
    expect(extractMentions('@a\u20112 hi')).toEqual(['a-2']);
    expect(extractMentions('@a-1—ok')).toEqual(['a-1']);
  });
});

describe('POST /v1/messages (no db)', () => {
  let server: Server;
  beforeAll(async () => {
    server = await listen(unreachable);
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('400 on bad threadId', async () => {
    const res = await post(server, { threadId: 'x', text: 'hi' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_body');
  });
  it('400 on empty text and invalid json', async () => {
    expect((await post(server, { threadId, text: '  ' })).status).toBe(400);
    expect((await post(server, '{nope')).status).toBe(400);
  });
  it('401 without valid token', async () => {
    const expected = { code: 'unauthorized', message: 'authentication required' };
    const bad = await post(server, { threadId, text: 'hi' }, 'Bearer bad');
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual(expected);
    const res = await post(server, { threadId, text: 'hi' }, 'good');
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(expected);
  });
  it('401 without Bearer prefix and verifier not called', async () => {
    verifyCalls.n = 0;
    expect((await post(server, { threadId, text: 'hi' }, 'good')).status).toBe(401);
    expect(verifyCalls.n).toBe(0);
  });
  it('403 when user not provisioned', async () => {
    expect((await post(server, { threadId, text: 'hi' }, NEW_TOKEN)).status).toBe(403);
  });
  it('413 on oversized body', async () => {
    const res = await post(server, { threadId, text: 'a'.repeat(OVERSIZE) });
    expect(res.status).toBe(413);
  });
  it('404 on other routes', async () => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/other`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'not_found', message: 'not found' });
  });
  it('204 CORS preflight', async () => {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });
});

const JWKS_DOWN = 'Bearer jwks-down';
const discoveryVerifier: BearerVerifier = {
  verify: async (h) => {
    if (h === JWKS_DOWN) throw new AuthError('discovery', 'OIDC discovery failed');
    throw new AuthError('invalid', 'bad');
  },
};

function listenWithVerifier(verifier: BearerVerifier): Promise<Server> {
  const handler = createMessagesHandler({
    verifier,
    users,
    pool: unreachable,
    webOrigin: ORIGIN,
    logger: createLogger('test', 'silent'),
  });
  const server = createServer(handler);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

describe('POST /v1/messages when OIDC discovery fails', () => {
  let server: Server;
  beforeAll(async () => {
    server = await listenWithVerifier(discoveryVerifier);
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('503 auth_unavailable with Retry-After when JWKS is down', async () => {
    const res = await post(server, { threadId, text: 'hi' }, JWKS_DOWN);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(AUTH_RETRY_AFTER_SECONDS));
    const body = { code: 'auth_unavailable', message: 'authentication service unavailable' };
    expect(await res.json()).toEqual(body);
  });
  it('401 for an invalid token while discovery is failing', async () => {
    const res = await post(server, { threadId, text: 'hi' }, 'Bearer forged');
    expect(res.status).toBe(401);
    expect(res.headers.get('retry-after')).toBeNull();
  });
});
