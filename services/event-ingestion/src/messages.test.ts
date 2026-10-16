import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { AuthError, createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { createMessagesHandler, extractMentions } from './messages.js';
import type { MessagesDeps } from './messages.js';

const ORIGIN = 'http://web.test';
const OK_TOKEN = 'Bearer good';
const NEW_TOKEN = 'Bearer new';
const userId = ulid();
const threadId = ulid();
const OVERSIZE = 70 * 1024;

let verifyCalls = 0;
const verifier = {
  verify: async (h: string | undefined) => {
    verifyCalls += 1;
    if (h !== OK_TOKEN && h !== NEW_TOKEN) throw new AuthError('invalid', 'bad');
    return { issuer: 'iss', subject: h === NEW_TOKEN ? 'new' : 'sub', preferredUsername: 'u' };
  },
};
const users = {
  resolveUser: async (req: { issuer: string; subject: string }) => {
    if (req.subject === 'new') throw new ConnectError('nf', Code.NotFound);
    return { userId };
  },
};
const unreachable = new Proxy(
  {},
  {
    get: () => {
      throw new Error('pool must not be used');
    },
  },
) as unknown as pg.Pool;

function listen(pool: pg.Pool): Promise<Server> {
  const deps: MessagesDeps = {
    verifier,
    users,
    pool,
    webOrigin: ORIGIN,
    logger: createLogger('test', 'silent'),
  };
  const server = createServer(createMessagesHandler(deps));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function post(server: Server, body: unknown, auth: string | undefined = OK_TOKEN) {
  const { port } = server.address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('extractMentions', () => {
  it('dedupes and caps', () => {
    expect(extractMentions('@a @a @b-1')).toEqual(['a', 'b-1']);
    const many = Array.from({ length: 20 }, (_, i) => `@m${i}`).join(' ');
    expect(extractMentions(many)).toHaveLength(10);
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
    verifyCalls = 0;
    expect((await post(server, { threadId, text: 'hi' }, 'good')).status).toBe(401);
    expect(verifyCalls).toBe(0);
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

describe.skipIf(!process.env.DATABASE_URL)('POST /v1/messages (db)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let server: Server;
  beforeAll(async () => {
    server = await listen(pool);
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  it('202 and stores the event', async () => {
    const res = await post(server, { threadId, text: ' hi @bot @bot ' });
    expect(res.status).toBe(202);
    const { eventId } = (await res.json()) as { eventId: string };
    const rows = await withUserContext(pool, userId, async (c) => {
      const r = await c.query(
        'SELECT type, payload, source, trust FROM event_log.event WHERE id=$1',
        [eventId],
      );
      return r.rows as {
        type: string;
        payload: Record<string, unknown>;
        source: string;
        trust: string;
      }[];
    });
    expect(rows[0]?.type).toBe('message.received');
    expect(rows[0]?.payload).toEqual({ threadId, text: 'hi @bot @bot', mentions: ['bot'] });
    expect(rows[0]?.trust).toBe('user');
  });
});
