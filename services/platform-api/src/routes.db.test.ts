import { createPool, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { monotonicFactory, ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import {
  insertAgentPair,
  insertMessage,
  stubAgents,
  stubDirectory,
  stubVerifier,
} from './test-helpers.js';

const USER_A = ulid();
const USER_B = ulid();
const ORIGIN = 'https://app.example';
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = createPool(process.env.DATABASE_URL ?? '');
// The routes read as platform_api_reader, the deployed role (the only one that may run the
// thread lookup functions); `pool` seeds.
const reader = createPool(process.env.DATABASE_URL ?? '');
reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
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
      pool: reader,
      webOrigin: ORIGIN,
    }),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  if (hasDb) await Promise.all([pool.end(), reader.end()]);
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

/** A latest/before history page as the route answers it. */
interface HistoryPage {
  events: { id: string; type: string }[];
  prevBefore: string | null;
  openTasks?: { id: string }[];
  endedTasks: { id: string }[];
}

// Monotonic so the seeded events sort in insertion order.
const nextId = monotonicFactory();
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, now(), $5, 'agent-runtime', 'system')`;
const INSERT_AGENT_MESSAGE = `INSERT INTO runtime.agent_message
  (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
   idempotency_key, hop, sender_task_id, text, event_id, kind)
  VALUES ($1, $2, $3, $4, $5, $5, $6, 1, $7, 'hi', $8, $9)`;

async function seed(type: string, payload: object, taskId: string | null = null): Promise<string> {
  const id = nextId();
  const values = [id, taskId, type, JSON.stringify(payload), USER_A];
  await withUserContext(pool, USER_A, (c) => c.query(INSERT_EVENT, values));
  return id;
}

/** An agent.message event of `threadId`, with a message row unless `hidden`. */
async function seedAgentMessage(
  agents: { senderAgentId: string; recipientAgentId: string },
  threadId: string,
  opts: { hidden?: boolean; kind?: string; senderThreadId?: string } = {},
): Promise<string> {
  const eventId = await seed('agent.message', { threadId, senderThreadId: opts.senderThreadId });
  if (opts.hidden === true) return eventId;
  const messageId = ulid();
  const row = [messageId, USER_A, agents.senderAgentId, agents.recipientAgentId, threadId];
  const values = [...row, `k-${messageId}`, ulid(), eventId, opts.kind ?? 'message'];
  await withUserContext(pool, USER_A, (c) => c.query(INSERT_AGENT_MESSAGE, values));
  return eventId;
}

const page = async (path: string, user = 'a'): Promise<HistoryPage> => {
  const res = await get(path, user);
  expect(res.status).toBe(200);
  return (await res.json()) as HistoryPage;
};

/** Every event id of a thread, read forwards with after/limit. */
async function walkAfter(threadId: string): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  do {
    const cursor: string = after === null ? '' : `&after=${after}`;
    const res = await get(`/v1/threads/${threadId}/events?limit=3${cursor}`);
    const body = (await res.json()) as { events: { id: string }[]; nextAfter: string | null };
    ids.push(...body.events.map((e) => e.id));
    after = body.nextAfter;
  } while (after !== null);
  return ids;
}

/** Every event id of a thread, read backwards with latest then before; each cursor is older. */
async function walkBack(threadId: string): Promise<string[]> {
  const pages: string[][] = [];
  let before: string | null = null;
  for (;;) {
    const cursor: string = before === null ? 'latest=true' : `before=${before}`;
    const body = await page(`/v1/threads/${threadId}/events?${cursor}&messages=1`);
    pages.unshift(body.events.map((e) => e.id));
    if (body.prevBefore === null) return pages.flat();
    if (before !== null) expect(body.prevBefore < before).toBe(true);
    before = body.prevBefore;
  }
}

describe.skipIf(!hasDb)('thread history pages (requires DATABASE_URL)', () => {
  let agents: { senderAgentId: string; recipientAgentId: string };

  beforeAll(async () => {
    agents = await insertAgentPair(pool, USER_A);
  });

  it('walks latest then before back to the start: the after walk, no gap or duplicate', async () => {
    const thread = ulid();
    const child = ulid();
    const taskId = ulid();
    const first = await seed('task.created', { taskId, threadId: thread }, taskId);
    await seedAgentMessage(agents, thread, { hidden: true });
    const asked = await seed('message.received', { threadId: thread });
    await seed('policy.decision', { outcome: 'block', stage: 'judge' }, taskId);
    await seed('brain.lesson_served', { threadId: thread });
    await seedAgentMessage(agents, child, { kind: 'delegation', senderThreadId: thread });
    await seed('agent.message.dropped', { threadId: thread });
    await seed('agent.reply', { threadId: thread, taskId });
    await seed('task.completed', { taskId, threadId: thread }, taskId);
    await seed('agent_wake.event_abandoned', { threadId: thread });
    await seedAgentMessage(agents, thread, { hidden: true });
    await seedAgentMessage(agents, thread);
    await seed('message.received', { threadId: ulid() });

    const forwards = await walkAfter(thread);
    expect(forwards).toHaveLength(10);
    expect(forwards[0]).toBe(first);
    expect(await walkBack(thread)).toEqual(forwards);
    // Hidden agent messages are walked past but never counted as messages.
    // The 4th message back is `asked` (agent message, reply, delegation, asked).
    const four = await page(`/v1/threads/${thread}/events?latest=true&messages=4`);
    expect(four.events[0]?.id).toBe(asked);
    expect(four.prevBefore).toBe(asked);
  });

  it('lists open tasks older than the latest page, not finished ones; another user sees nothing', async () => {
    const thread = ulid();
    const open = ulid();
    const done = ulid();
    const openCreated = await seed('task.created', { taskId: open, threadId: thread }, open);
    await seed('task.created', { taskId: done, threadId: thread }, done);
    await seed('task.failed', { taskId: done, threadId: thread }, done);
    const last = await seed('message.received', { threadId: thread });
    const latest = await page(`/v1/threads/${thread}/events?latest=true&messages=1`);
    expect(latest.events.map((e) => e.id)).toEqual([last]);
    expect(latest.openTasks?.map((t) => t.id)).toEqual([openCreated]);
    const older = await page(`/v1/threads/${thread}/events?before=${last}`);
    expect(older).not.toHaveProperty('openTasks');
    expect(older.prevBefore).toBeNull();
    const other = await page(`/v1/threads/${thread}/events?latest=true`, 'b');
    expect(other).toEqual({ events: [], prevBefore: null, openTasks: [], endedTasks: [] });
  });

  it('adds the older task.created of each task a page ends, never of one ended before it', async () => {
    const thread = ulid();
    const failed = ulid();
    const done = ulid();
    const failedCreated = await seed('task.created', { taskId: failed, threadId: thread }, failed);
    await seed('task.created', { taskId: done, threadId: thread }, done);
    await seed('task.completed', { taskId: done, threadId: thread }, done);
    const asked = await seed('message.received', { threadId: thread });
    await seed('task.feedback', { taskId: done, threadId: thread }, done);
    await seed('task.failed', { taskId: failed, threadId: thread }, failed);
    const latest = await page(`/v1/threads/${thread}/events?latest=true&messages=1`);
    expect(latest.events[0]?.id).toBe(asked);
    expect(latest.endedTasks.map((t) => t.id)).toEqual([failedCreated]);
    expect(latest.openTasks).toEqual([]);
    const last = await seed('message.received', { threadId: thread });
    const older = await page(`/v1/threads/${thread}/events?before=${last}&messages=1`);
    expect(older.endedTasks.map((t) => t.id)).toEqual([failedCreated]);
    const other = await page(`/v1/threads/${thread}/events?before=${last}&messages=1`, 'b');
    expect(other.endedTasks).toEqual([]);
  });
});
