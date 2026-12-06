/**
 * The login block while an erasure request is open (Refs #1430, E2 slice 2, part 2): an account
 * whose status is `erasure_pending` gets 403 `account_erasure_pending` on every route except
 * `GET` and `DELETE /v1/account/erasure`; no other status gets that exception; the serving
 * replica forgets its cached `approved` answer when a request is filed.
 */
import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubAgents } from './test-helpers.js';
import { createUserCache } from './user-cache.js';

const USER = '01J0000000000000000000000A';
const HTTP_FORBIDDEN = 403;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_ACCEPTED = 202;

let status = 'approved';
/** Statements the fake database ran, in order. */
let ran: string[] = [];

const verifier: Verifier = {
  verify: () =>
    Promise.resolve({
      issuer: 'https://issuer',
      subject: 'a',
      preferredUsername: 'name',
      email: 'a@example.com',
      emailVerified: true,
      acr: 'stepup',
      authTime: Math.floor(Date.now() / 1000),
    }),
};
const directory = {
  ensureUser: () =>
    Promise.resolve({ userId: USER, username: 'n', defaultAgentId: '', created: false, status }),
} as unknown as Client<typeof UserDirectory>;

/** A pool whose client answers the erasure statements: no open request, an insert that succeeds. */
const pool = {
  connect: () =>
    Promise.resolve({
      query: (text: string) => {
        ran.push(text);
        if (text.includes('INSERT INTO registry.erasure_request')) {
          status = 'erasure_pending';
          return Promise.resolve({ rows: [{ id: 'r1', grace_until: new Date(0) }] });
        }
        return Promise.resolve({ rows: [] });
      },
      release: () => undefined,
    }),
} as unknown as pg.Pool;

let server: HttpServer;
const call = async (method: string, path: string): Promise<{ status: number; code: string }> => {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: 'Bearer good-a' },
  });
  const body = (await res.json().catch(() => ({}))) as { code?: string };
  return { status: res.status, code: body.code ?? '' };
};

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier,
      userDirectory: directory,
      userCache: createUserCache(),
      agents: stubAgents(() => ({ agents: [], nextPageToken: '' })),
      pool,
      webOrigin: 'https://app.example',
    }),
  });
});

afterAll(async () => {
  await server.close();
});

/** Routes that exist: every one but GET and DELETE of the erasure route is refused. */
const BLOCKED: [string, string][] = [
  ['GET', '/v1/me'],
  ['GET', '/v1/agents'],
  ['POST', '/v1/agents'],
  ['GET', '/v1/rooms'],
  ['POST', '/v1/account/erasure'],
];
/** Variants of the erasure path that match no route: 404 before any gate, never an exception. */
const NOT_ROUTES: [string, string][] = [
  ['GET', '/v1/account/erasure/x'],
  ['DELETE', '/v1/account/erasure/x'],
  ['GET', '/v1/account/erasure/'],
  ['GET', '/v1/account/erasure%2Fx'],
  ['PUT', '/v1/account/erasure'],
];

describe('platform-api gate for an erasure-pending account', () => {
  it.each(BLOCKED)(
    '%s %s answers 403 account_erasure_pending and runs no statement',
    async (method, path) => {
      status = 'erasure_pending';
      ran = [];
      expect(await call(method, path)).toEqual({
        status: HTTP_FORBIDDEN,
        code: 'account_erasure_pending',
      });
      expect(ran).toEqual([]);
    },
  );

  it.each(NOT_ROUTES)(
    '%s %s is not a route, so it gets no exception either',
    async (method, path) => {
      status = 'erasure_pending';
      ran = [];
      expect((await call(method, path)).status).toBe(HTTP_NOT_FOUND);
      expect(ran).toEqual([]);
    },
  );

  it('lets GET and DELETE /v1/account/erasure through to the handler', async () => {
    status = 'erasure_pending';
    ran = [];
    expect((await call('GET', '/v1/account/erasure')).status).toBe(HTTP_OK);
    // No pending request in the fake database: the handler's own 404, not the gate's 403.
    expect(await call('DELETE', '/v1/account/erasure')).toEqual({
      status: HTTP_NOT_FOUND,
      code: 'no_pending_request',
    });
    expect(ran.length).toBeGreaterThan(0);
  });

  it.each(['suspended', 'rejected', 'pending'])(
    'a %s account gets no exception on the erasure routes',
    async (s) => {
      status = s;
      ran = [];
      for (const method of ['GET', 'DELETE']) {
        const out = await call(method, '/v1/account/erasure');
        expect(out.status).toBe(HTTP_FORBIDDEN);
        expect(out.code).toBe(`account_${s}`);
      }
      expect(ran).toEqual([]);
    },
  );

  it('an approved account still reaches every route (the gate adds nothing)', async () => {
    status = 'approved';
    expect((await call('GET', '/v1/me')).status).toBe(HTTP_OK);
    expect((await call('GET', '/v1/account/erasure')).status).toBe(HTTP_OK);
  });

  it('the serving replica forgets its cached approved answer when a request is filed', async () => {
    status = 'approved';
    // Cached as approved by this first request (the cache keeps only approved answers).
    expect((await call('GET', '/v1/me')).status).toBe(HTTP_OK);
    // The fake insert flips the registry status, as the real one does through the derived status.
    expect((await call('POST', '/v1/account/erasure')).status).toBe(HTTP_ACCEPTED);
    expect(await call('GET', '/v1/me')).toEqual({
      status: HTTP_FORBIDDEN,
      code: 'account_erasure_pending',
    });
  });

  it('the status is not cached once it leaves approved, so the first request after a cancel is allowed', async () => {
    status = 'erasure_pending';
    expect((await call('GET', '/v1/me')).status).toBe(HTTP_FORBIDDEN);
    status = 'approved'; // what the registry answers once the request is cancelled
    expect((await call('GET', '/v1/me')).status).toBe(HTTP_OK);
  });
});
