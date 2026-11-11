import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, spiffeId, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { createChannelMessagesHandler } from './channel-messages.js';

const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fxCache = new Map<string, Buffer>();
const fx = (name: string): Buffer => {
  let buf = fxCache.get(name);
  if (buf === undefined) {
    buf = readFileSync(new URL(FIXTURES + name, import.meta.url));
    fxCache.set(name, buf);
  }
  return buf;
};
const userId = ulid();
const threadId = ulid();
const OVERSIZE = 70 * 1024;
const channel = { kind: 'slack', conversationRef: 'C1:T1', externalUserId: 'U1' };

const { pool: fake, calls: queries } = fakePool();
let lookup: () => Promise<{ status: string }> = () => Promise.resolve({ status: 'approved' });
const users = { getAccountStatus: () => lookup() };

let server: HttpServer;
beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  server = await startHttpServer({
    service: 'test',
    port: 0,
    host: '127.0.0.1',
    logger,
    tls: { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
    handler: createChannelMessagesHandler({
      pool: fake,
      logger,
      users,
      allowedCallers: [spiffeId('allowed')],
    }),
  });
});
afterAll(() => server.close());

function post(who: string, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: server.port,
        path: '/v1/channel-messages',
        method: 'POST',
        ca: fx('test-ca.crt'),
        servername: 'localhost',
        cert: fx(`test-${who}.crt`),
        key: fx(`test-${who}.key`),
      },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => (data += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

describe('POST /v1/channel-messages without peer identity', () => {
  it('403 when the socket has no peer certificate', async () => {
    const handler = createChannelMessagesHandler({
      pool: fake,
      logger: createLogger('test', 'silent'),
      users,
    });
    const req = { url: '/v1/channel-messages', method: 'POST', socket: {} };
    let status = 0;
    const res = {
      statusCode: 0,
      setHeader: () => undefined,
      writeHead: (s: number) => {
        status = s;
        return res;
      },
      end: () => undefined,
    };
    await handler(req as never, res as never);
    expect(status || res.statusCode).toBe(403);
  });
});

describe('POST /v1/channel-messages', () => {
  it('202 and writes the event for the allowed caller', async () => {
    queries.length = 0;
    const res = await post('allowed', { userId, threadId, text: ' hi @bot ', channel });
    expect(res.status).toBe(202);
    const { eventId } = JSON.parse(res.body) as { eventId: string };
    const insert = queries.find((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(insert?.params[0]).toBe(eventId);
    expect(insert?.params[3]).toBe(userId);
    expect(insert?.params[4]).toBe('slack');
    expect(JSON.parse(insert?.params[2] as string)).toEqual({
      threadId,
      text: 'hi @bot',
      mentions: ['bot'],
      channel,
    });
  });
  it.each([
    ['pending', 'account_pending'],
    ['rejected', 'account_rejected'],
    ['bogus', 'account_pending'],
    ['', 'account_pending'],
  ])('403 and no insert for a %s account', async (status, code) => {
    lookup = () => Promise.resolve({ status });
    queries.length = 0;
    const res = await post('allowed', { userId, threadId, text: 'hi', channel });
    lookup = () => Promise.resolve({ status: 'approved' });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: code });
    expect(queries.some((q) => q.sql.includes('INSERT INTO event_log.event'))).toBe(false);
  });
  it('503 and no insert when the registry lookup fails', async () => {
    lookup = () => Promise.reject(new Error('down'));
    queries.length = 0;
    const res = await post('allowed', { userId, threadId, text: 'hi', channel });
    lookup = () => Promise.resolve({ status: 'approved' });
    expect(res.status).toBe(503);
    expect(queries.some((q) => q.sql.includes('INSERT INTO event_log.event'))).toBe(false);
  });
  it('403 for another caller', async () => {
    expect((await post('other', { userId, threadId, text: 'hi', channel })).status).toBe(403);
  });
  it('400 on bad body', async () => {
    expect((await post('allowed', { userId, threadId, text: 'hi' })).status).toBe(400);
    expect((await post('allowed', '{nope')).status).toBe(400);
  });
  it('413 on oversized body', async () => {
    const big = { userId, threadId, text: 'a'.repeat(OVERSIZE), channel };
    expect((await post('allowed', big)).status).toBe(413);
  });
});
