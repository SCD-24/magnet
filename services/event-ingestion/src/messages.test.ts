import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { messageReceivedSchema } from '@magnet/runtime-contracts';
import { AuthError, createLogger } from '@magnet/service-kit';
import type { BearerVerifier } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { AUTH_RETRY_AFTER_SECONDS, createMessagesHandler, extractMentions } from './messages.js';
import {
  listen,
  ORIGIN,
  post,
  threadId,
  users,
  verifyCalls,
  NEW_TOKEN,
  PENDING_TOKEN,
  REJECTED_TOKEN,
  WEIRD_TOKEN,
  BLANK_TOKEN,
} from './messages-harness.js';

const OVERSIZE = 70 * 1024;
const ATTACHMENT = {
  path: 'uploads/2026/cat.png',
  version: 3,
  sha256: 'b'.repeat(64),
  name: 'cat.png',
  mediaType: 'image/png',
  size: 99,
};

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
  it('403 account_pending / account_rejected before any write', async () => {
    const pending = await post(server, { threadId, text: 'hi' }, PENDING_TOKEN);
    expect(pending.status).toBe(403);
    expect(await pending.json()).toEqual({ error: 'account_pending' });
    const rejected = await post(server, { threadId, text: 'hi' }, REJECTED_TOKEN);
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: 'account_rejected' });
  });
  it('403 account_pending for unknown or missing status', async () => {
    for (const t of [WEIRD_TOKEN, BLANK_TOKEN]) {
      const res = await post(server, { threadId, text: 'hi' }, t);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'account_pending' });
    }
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

/**
 * Pool whose client records every query, so the stored event payload can be read back. Threads
 * listed in `archived` answer the thread_state read with an archived_at; every other read is empty.
 */
function recordingPool(archived: string[] = []): { pool: pg.Pool; inserts: unknown[][] } {
  const inserts: unknown[][] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('INSERT INTO event_log.event')) inserts.push(params ?? []);
      if (sql.includes('runtime.thread_state') && archived.includes(params?.[0] as string)) {
        return { rows: [{ archived_at: new Date() }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, inserts };
}

describe('POST /v1/messages attachments', () => {
  const { pool, inserts } = recordingPool();
  let server: Server;
  beforeAll(async () => {
    server = await listen(pool);
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('stores pinned references that parse back through messageReceivedSchema', async () => {
    const res = await post(server, { threadId, text: ' see ', attachments: [ATTACHMENT] });
    expect(res.status).toBe(202);
    const stored = JSON.parse(inserts.at(-1)?.[2] as string);
    const parsed = messageReceivedSchema.parse(stored);
    expect(parsed.attachments).toEqual([ATTACHMENT]);
    expect(parsed.text).toBe('see');
  });
  it('accepts an attachment-only message', async () => {
    const res = await post(server, { threadId, attachments: [ATTACHMENT] });
    expect(res.status).toBe(202);
    const parsed = messageReceivedSchema.parse(JSON.parse(inserts.at(-1)?.[2] as string));
    expect(parsed.attachments).toEqual([ATTACHMENT]);
  });
  it('stores the paste flag on a pasted text reference', async () => {
    const paste = { ...ATTACHMENT, name: 'note.txt', mediaType: 'text/plain', source: 'paste' };
    const res = await post(server, { threadId, attachments: [paste] });
    expect(res.status).toBe(202);
    const stored = JSON.parse(inserts.at(-1)?.[2] as string);
    expect(stored.attachments).toEqual([paste]);
    expect(messageReceivedSchema.parse(stored).attachments).toEqual([paste]);
  });
  it('400 with neither text nor attachments, outside uploads/, 11 references, or a bad paste ref', async () => {
    const before = inserts.length;
    const paste = { ...ATTACHMENT, source: 'paste' };
    const bad = [
      { threadId, attachments: [] },
      { threadId, attachments: [{ ...ATTACHMENT, path: 'files/a.png' }] },
      { threadId, attachments: Array.from({ length: 11 }, () => ATTACHMENT) },
      { threadId, attachments: [{ ...paste, path: 'files/note.txt' }] },
      { threadId, attachments: [paste] },
    ];
    for (const body of bad) expect((await post(server, body)).status).toBe(400);
    expect(inserts.length).toBe(before);
  });
});

describe('POST /v1/messages side flag and archived threads', () => {
  const archivedId = ulid();
  const { pool, inserts } = recordingPool([archivedId]);
  let server: Server;
  beforeAll(async () => {
    server = await listen(pool);
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('stores side: true when the caller sets it', async () => {
    const res = await post(server, { threadId, text: 'side q', side: true });
    expect(res.status).toBe(202);
    const stored = JSON.parse(inserts.at(-1)?.[2] as string);
    expect(stored.side).toBe(true);
    expect(messageReceivedSchema.parse(stored).side).toBe(true);
  });
  it('stores no side key when side is false or absent', async () => {
    expect((await post(server, { threadId, text: 'a', side: false })).status).toBe(202);
    expect('side' in JSON.parse(inserts.at(-1)?.[2] as string)).toBe(false);
    expect((await post(server, { threadId, text: 'b' })).status).toBe(202);
    expect('side' in JSON.parse(inserts.at(-1)?.[2] as string)).toBe(false);
  });
  it('409 thread_archived for an archived 1:1 thread, with no insert', async () => {
    const before = inserts.length;
    const res = await post(server, { threadId: archivedId, text: 'hi' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'thread_archived', message: 'thread is archived' });
    expect(inserts.length).toBe(before);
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
