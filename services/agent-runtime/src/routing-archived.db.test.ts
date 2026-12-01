import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { wakeAgent } from './agent-wake.js';
import { wakeOf } from './room-reply-subscriber.js';
import { createTaskFromSeed } from './routing.js';
import type { RoutingDeps, TaskSeed } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #1214 R2: a chat archived after a subscriber's early check and before the task insert still gets
 * no task. The check runs on the insert's own transaction, as runtime_service under RLS.
 */
describe.skipIf(!DATABASE_URL)('task insert and an archived thread (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const start = vi.fn(() => Promise.resolve());
  const deps = {
    pool: runtime,
    agents: {
      getAgent: vi.fn(() => Promise.resolve({ id: agentId, definitionVersion: '1' })),
      resolveHandle: vi.fn(),
      getDefaultAgent: vi.fn(),
    },
    temporal: { workflow: { start } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  } as unknown as RoutingDeps;

  beforeAll(async () => {
    await withUserContext(admin, userId, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `ra-${userId}`,
      ]),
    );
  }, TIMEOUT_MS);

  beforeEach(() => start.mockClear());

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const archiveThread = (thread: string) =>
    withUserContext(admin, userId, (c) =>
      c.query(
        'INSERT INTO runtime.thread_state (thread_id, user_id, archived_at) VALUES ($1, $2, now())',
        [thread, userId],
      ),
    );

  const archiveRoom = (room: string) =>
    withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
        room,
        userId,
        'Team',
      ]);
      await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [room]);
    });

  const seedFor = (thread: string, flag: boolean): TaskSeed => ({
    row: { id: ulid(), user_id: userId, payload: {} },
    agentId,
    goal: 'wake',
    requestedBy: 'system',
    hop: 0,
    correlationId: null,
    ...(flag ? { skipIfArchived: true } : {}),
    run: { root: ulid() },
    input: { threadId: thread, mode: 'normal', unattended: true, userText: 'hi' },
  });

  const rowsFor = (eventId: string) =>
    withUserContext(runtime, userId, async (c) => {
      const tasks = await c.query('SELECT id FROM runtime.task WHERE source_event_id = $1', [
        eventId,
      ]);
      return tasks.rows.length;
    });

  it(
    'creates no task in an archived 1:1 thread, and starts no workflow',
    async () => {
      const thread = ulid();
      await archiveThread(thread);
      const seed = seedFor(thread, true);
      await createTaskFromSeed(deps, seed);
      expect(await rowsFor(seed.row.id)).toBe(0);
      expect(start).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'creates no task in an archived room',
    async () => {
      const room = ulid();
      await archiveRoom(room);
      const seed = seedFor(room, true);
      await createTaskFromSeed(deps, seed);
      expect(await rowsFor(seed.row.id)).toBe(0);
      expect(start).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'creates the task in a thread that is not archived',
    async () => {
      const seed = seedFor(ulid(), true);
      await createTaskFromSeed(deps, seed);
      expect(await rowsFor(seed.row.id)).toBe(1);
      expect(start).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  it(
    'does not refuse a replay of a task that already exists, and a seed without the flag is not checked',
    async () => {
      const thread = ulid();
      const seed = seedFor(thread, true);
      await createTaskFromSeed(deps, seed);
      await archiveThread(thread);
      await createTaskFromSeed(deps, seed);
      expect(await rowsFor(seed.row.id)).toBe(1);
      const unflagged = seedFor(thread, false);
      await createTaskFromSeed(deps, unflagged);
      expect(await rowsFor(unflagged.row.id)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a room @mention wake and a live one: the archived room gets no task, the live room does (#1214 L1)',
    async () => {
      const [archived, live] = [ulid(), ulid()];
      await archiveRoom(archived);
      const mention = (room: string) => {
        const row = { id: ulid(), user_id: userId, payload: {} };
        const reply = { taskId: ulid(), threadId: room, agentId: ulid(), text: 'hi @a' };
        const target = { agentId, hop: 1, correlationId: ulid() };
        return { row, wake: wakeOf(row, reply, target, { maxWakes: 10 }) };
      };
      const gone = mention(archived);
      await wakeAgent(deps, gone.wake);
      expect(await rowsFor(gone.row.id)).toBe(0);
      expect(start).not.toHaveBeenCalled();
      const kept = mention(live);
      await wakeAgent(deps, kept.wake);
      expect(await rowsFor(kept.row.id)).toBe(1);
    },
    TIMEOUT_MS,
  );
});
