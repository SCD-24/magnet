import { createPool, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { monotonicFactory, ulid } from 'ulid';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStream, STREAM_REPLAY_MAX } from './stream.js';
import type { Stream } from './stream.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

interface Frame {
  type: string;
  replayed?: number;
  event?: { id: string };
}

const USERS = {
  a: ulid(),
  b: ulid(),
  c: ulid(),
  d: ulid(),
  e: ulid(),
  f: ulid(),
  g: ulid(),
  p: ulid(),
};
const HOUR_MS = 60 * 60 * 1000;
const WAIT = { timeout: 5000, interval: 10 };
const next = monotonicFactory();
const databaseUrl = process.env.DATABASE_URL;
const url0 = databaseUrl ?? 'postgres://unused@localhost/unused';
const pool = createPool(url0);
const readerPool = createPool(url0);
readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));

const replayHooks: { before: () => Promise<void>; after: () => Promise<void> } = {
  before: () => Promise.resolve(),
  after: () => Promise.resolve(),
};

const wrapped = new WeakSet<object>();
let checkedOut = 0;

const hookedPool = {
  connect: async (): Promise<pg.PoolClient> => {
    checkedOut += 1;
    let client: pg.PoolClient;
    try {
      client = await readerPool.connect();
    } catch (err) {
      checkedOut -= 1;
      throw err;
    }
    const release = client.release.bind(client);
    client.release = (...args: Parameters<pg.PoolClient['release']>) => {
      checkedOut -= 1;
      release(...args);
    };
    if (wrapped.has(client)) return client;
    wrapped.add(client);
    const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      const replay = String(args[0]).includes('ORDER BY e.id LIMIT');
      if (replay) await replayHooks.before();
      const res = await query(...args);
      if (replay) await replayHooks.after();
      return res;
    };
    return client;
  },
} as unknown as pg.Pool;

let stream: Stream;
let server: HttpServer;
let url: string;

beforeAll(async () => {
  const logger = createLogger('test', 'silent');
  const ids = {
    a: USERS.a,
    b: USERS.b,
    c: USERS.c,
    d: USERS.d,
    e: USERS.e,
    f: USERS.f,
    g: USERS.g,
    p: USERS.p,
  };
  stream = createStream({
    verifier: stubVerifier,
    userDirectory: stubDirectory(ids),
    pool: hookedPool,
    logger,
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

const asIngestion = <T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
  withUserContext(pool, userId, async (c) => {
    await c.query('SET LOCAL ROLE event_ingestion_writer');
    return fn(c);
  });

async function insertEvent(userId: string, id: string): Promise<string> {
  await asIngestion(userId, (c) =>
    c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
       VALUES ($1, 'message.received', '{}', now(), $2, 'web-app', 'user')`,
      [id, userId],
    ),
  );
  return id;
}

async function insertMany(userId: string, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => next());
  await asIngestion(userId, (c) =>
    c.query(
      `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
       SELECT i, 'message.received', '{}', now(), $2, 'web-app', 'user' FROM unnest($1::text[]) AS i`,
      [ids, userId],
    ),
  );
  return ids;
}

async function resume(user: keyof typeof USERS, after?: string) {
  const frames: Frame[] = [];
  const ws = new WebSocket(url);
  ws.on('message', (d) => frames.push(JSON.parse(String(d)) as Frame));
  await new Promise((resolve) => ws.once('open', resolve));
  ws.send(JSON.stringify({ type: 'auth', token: `good-${user}`, ...(after ? { after } : {}) }));
  await vi.waitFor(() => expect(frames.some((f) => f.type === 'ready')).toBe(true), WAIT);
  return { ws, frames };
}

const eventIds = (frames: Frame[]): (string | undefined)[] =>
  frames.filter((f) => f.type === 'event').map((f) => f.event?.id);

let probe: { ws: WebSocket; frames: Frame[] };

async function probeDelivered(timeout = WAIT.timeout): Promise<void> {
  const id = await insertEvent(USERS.p, next());
  await vi.waitFor(() => expect(eventIds(probe.frames)).toContain(id), { ...WAIT, timeout });
}

const fetchesDone = (otherCheckouts = 0): Promise<void> =>
  vi.waitFor(() => expect(checkedOut).toBe(otherCheckouts), WAIT);

async function settled(user: keyof typeof USERS, frames: Frame[]): Promise<Frame[]> {
  const first = await insertEvent(USERS[user], next());
  await vi.waitFor(() => expect(eventIds(frames)).toContain(first), WAIT);
  await fetchesDone();
  const second = await insertEvent(USERS[user], next());
  await vi.waitFor(() => expect(eventIds(frames)).toContain(second), WAIT);
  return frames.filter((f) => f.event?.id !== first && f.event?.id !== second);
}

describe.skipIf(databaseUrl === undefined)(
  'stream resume (requires DATABASE_URL)',
  { timeout: 20_000 },
  () => {
    beforeAll(async () => {
      probe = await resume('p');
      for (let attempt = 1; ; attempt += 1) {
        try {
          await probeDelivered(500);
          return;
        } catch (err) {
          if (attempt === 20) throw err;
        }
      }
    });

    afterAll(() => probe.ws.close());

    it('replays exactly the owner events after the cursor, in order, then ready', async () => {
      const e1 = await insertEvent(USERS.a, next());
      const other = await insertEvent(USERS.b, next());
      const e2 = await insertEvent(USERS.a, next());
      const e3 = await insertEvent(USERS.a, next());
      await probeDelivered();
      const { ws, frames: received } = await resume('a', e1);
      const frames = await settled('a', received);
      expect(frames.map((f) => f.type)).toEqual(['event', 'event', 'ready']);
      expect(eventIds(frames)).toEqual([e2, e3]);
      expect(eventIds(frames)).not.toContain(other);
      expect(frames[2]?.replayed).toBe(2);
      ws.close();
    });

    it('never replays another user events', async () => {
      const cursor = await insertEvent(USERS.c, next());
      const foreign = await insertEvent(USERS.d, next());
      await probeDelivered();
      const { ws, frames: received } = await resume('c', cursor);
      const frames = await settled('c', received);
      expect(eventIds(frames)).not.toContain(foreign);
      expect(frames).toEqual([{ type: 'ready', replayed: 0 }]);
      ws.close();
    });

    it('answers a plain connect with ready and replayed 0', async () => {
      const { ws, frames: received } = await resume('a');
      const frames = await settled('a', received);
      expect(frames).toEqual([{ type: 'ready', replayed: 0 }]);
      ws.close();
    });

    it('delivers an event inserted during the replay exactly once', async () => {
      const cursor = await insertEvent(USERS.f, next());
      const missed = await insertEvent(USERS.f, next());
      await probeDelivered();
      let early = '';
      let late = '';
      replayHooks.before = async () => {
        early = await insertEvent(USERS.f, next());
        await probeDelivered();
        await fetchesDone(1);
      };
      replayHooks.after = async () => {
        late = await insertEvent(USERS.f, next());
        await probeDelivered();
        await fetchesDone(1);
      };
      try {
        const { ws, frames: received } = await resume('f', cursor);
        const frames = await settled('f', received);
        expect(eventIds(frames)).toEqual([missed, early, late]);
        expect(eventIds(frames)).toHaveLength(3);
        ws.close();
      } finally {
        replayHooks.before = () => Promise.resolve();
        replayHooks.after = () => Promise.resolve();
      }
    });

    it('resyncs without replaying when more than the replay maximum was missed', async () => {
      const cursor = await insertEvent(USERS.e, next());
      await insertMany(USERS.e, STREAM_REPLAY_MAX + 1);
      await probeDelivered();
      const { ws, frames: received } = await resume('e', cursor);
      const frames = await settled('e', received);
      expect(frames.map((f) => f.type)).toEqual(['ready', 'resync']);
      expect(frames[0]?.replayed).toBe(0);
      ws.close();
    });

    it('replays exactly the replay maximum', async () => {
      const cursor = await insertEvent(USERS.d, next());
      const ids = await insertMany(USERS.d, STREAM_REPLAY_MAX);
      await probeDelivered();
      const { ws, frames: received } = await resume('d', cursor);
      const frames = await settled('d', received);
      expect(eventIds(frames)).toEqual(ids);
      expect(frames.at(-1)).toEqual({ type: 'ready', replayed: STREAM_REPLAY_MAX });
      ws.close();
    });

    it('delivers each replayed event once when its NOTIFY arrives during or after the replay', async () => {
      const cursor = await insertEvent(USERS.g, next());
      await probeDelivered();
      const ids = await insertMany(USERS.g, STREAM_REPLAY_MAX);
      const { ws, frames: received } = await resume('g', cursor);
      const frames = await settled('g', received);
      expect(eventIds(frames)).toEqual(ids);
      expect(frames.find((f) => f.type === 'ready')?.replayed).toBe(STREAM_REPLAY_MAX);
      ws.close();
    });

    it('resyncs without replaying when the cursor is older than 24 hours', async () => {
      const old = ulid(Date.now() - 25 * HOUR_MS);
      await insertEvent(USERS.b, next());
      await probeDelivered();
      const { ws, frames: received } = await resume('b', old);
      const frames = await settled('b', received);
      expect(frames.map((f) => f.type)).toEqual(['ready', 'resync']);
      expect(eventIds(frames)).toEqual([]);
      ws.close();
    });

    it('resyncs on a cursor that is not a ULID', async () => {
      const { ws, frames: received } = await resume('b', 'not-a-ulid');
      const frames = await settled('b', received);
      expect(frames.map((f) => f.type)).toEqual(['ready', 'resync']);
      ws.close();
    });
  },
);
