import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { insertMessage, stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const ORIGIN = 'https://app.example';
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = createPool(process.env.DATABASE_URL ?? '');
let server: HttpServer;
let base: string;

const get = (path: string, user = 'a'): Promise<Response> =>
  fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } });

beforeAll(async () => {
  server = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
      agents: stubAgents(() => ({})),
      pool,
      webOrigin: ORIGIN,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  if (hasDb) await pool.end();
});

describe.skipIf(!hasDb)('thread events (requires DATABASE_URL)', () => {
  it('returns only the caller own events and paginates', async () => {
    const threadId = ulid();
    const first = await insertMessage(pool, USER_A, threadId);
    const second = await insertMessage(pool, USER_A, threadId);
    await insertMessage(pool, USER_B, threadId);
    const body = (await (await get(`/v1/threads/${threadId}/events`)).json()) as {
      events: { id: string }[];
      nextAfter: string | null;
    };
    expect(body.events.map((e) => e.id)).toEqual([first, second]);
    expect(body.nextAfter).toBeNull();
    const page = (await (await get(`/v1/threads/${threadId}/events?limit=1`)).json()) as {
      nextAfter: string | null;
    };
    expect(page.nextAfter).toBe(first);
  });
});
