import { AgentMessageStreamFrame } from '@magnet/api-contract';
import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import {
  insertAgentMessage,
  insertAgentPair,
  insertMessage,
  stubDirectory,
  stubVerifier,
} from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const SHORT_TIMEOUT_MS = 50;
const UNAUTHORIZED = 4401;
const NO_EVENT_WAIT_MS = 300;
const SECRET = 'top secret agent text';
const databaseUrl = process.env.DATABASE_URL;
const pool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
// The hub reads as platform_api_reader, as in production; `pool` seeds rows as the migrator.
const readerPool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
let stream: Stream;
let server: HttpServer;
let url: string;

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  stream = createStream({
    verifier: stubVerifier,
    userDirectory: stubDirectory({ a: USER_A, b: USER_B }),
    pool: databaseUrl === undefined ? pool : readerPool,
    logger,
    authTimeoutMs: SHORT_TIMEOUT_MS,
    ...(databaseUrl === undefined ? {} : { databaseUrl }),
  });
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: (_req, res) => res.end(),
    onUpgrade: stream.onUpgrade,
  });
  url = `ws://127.0.0.1:${server.port}/v1/stream`;
});

afterAll(async () => {
  await stream.close();
  await server.close();
  await pool.end();
  await readerPool.end();
});

function closeCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

function nextFrame(
  ws: WebSocket,
): Promise<{ type: string; event?: { id: string; text?: string } }> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(String(d)))));
}

async function login(user: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise((resolve) => ws.once('open', resolve));
  const ready = nextFrame(ws);
  ws.send(JSON.stringify({ type: 'auth', token: `good-${user}` }));
  expect((await ready).type).toBe('ready');
  return ws;
}

describe('stream auth', () => {
  it('closes 4401 when no auth frame arrives in time', async () => {
    const ws = new WebSocket(url);
    expect(await closeCode(ws)).toBe(UNAUTHORIZED);
  });

  it('closes 4401 on a bad token', async () => {
    const ws = new WebSocket(url);
    await new Promise((resolve) => ws.once('open', resolve));
    const closed = closeCode(ws);
    ws.send(JSON.stringify({ type: 'auth', token: 'evil' }));
    expect(await closed).toBe(UNAUTHORIZED);
  });

  it('destroys upgrades on other paths', async () => {
    const ws = new WebSocket(url.replace('/v1/stream', '/other'));
    const err = await new Promise((resolve) => ws.once('error', resolve));
    expect(err).toBeInstanceOf(Error);
  });
});

describe.skipIf(databaseUrl === undefined)('stream delivery (requires DATABASE_URL)', () => {
  it('delivers a user event to that user only', async () => {
    const a = await login('a');
    const b = await login('b');
    let leaked = false;
    b.on('message', () => (leaked = true));
    const got = nextFrame(a);
    const id = await insertMessage(pool, USER_A, ulid());
    const frame = await got;
    expect(frame.type).toBe('event');
    expect(frame.event?.id).toBe(id);
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(leaked).toBe(false);
    a.close();
    b.close();
  });

  it('sends an agent message as an item with its text, to its owner only', async () => {
    const threadId = ulid();
    const agents = await insertAgentPair(pool, USER_A);
    const a = await login('a');
    const b = await login('b');
    const leaked: string[] = [];
    b.on('message', (d) => leaked.push(String(d)));
    const got = nextFrame(a);
    const { eventId } = await insertAgentMessage(pool, {
      userId: USER_A,
      threadId,
      text: SECRET,
      ...agents,
    });
    const raw = await got;
    const frame = AgentMessageStreamFrame.parse(raw);
    expect(frame.event).toMatchObject({
      type: 'agent_message',
      id: eventId,
      thread_id: threadId,
      text: SECRET,
    });
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(leaked).toEqual([]);
    a.close();
    b.close();
  });

  it('sends nothing for an agent.message event without a visible message', async () => {
    const agents = await insertAgentPair(pool, USER_B);
    const b = await login('b');
    const frames: string[] = [];
    b.on('message', (d) => frames.push(String(d)));
    await insertAgentMessage(pool, {
      userId: USER_B,
      threadId: ulid(),
      text: SECRET,
      eventOnly: true,
      ...agents,
    });
    await new Promise((resolve) => setTimeout(resolve, NO_EVENT_WAIT_MS));
    expect(frames).toEqual([]);
    b.close();
  });
});
