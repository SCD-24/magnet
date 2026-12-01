import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { replySurface } from './context-reply-surface.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const INSERT_EVENT = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5, $6)`;
const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id,
   routine_id, unattended)
  VALUES ($1, $2, 'g', 'queued', $7, $3, 'normal', 0, $4, $5, $6)`;

type Seed = {
  type?: string;
  source?: string;
  trust?: string;
  routine?: boolean;
  unattended?: boolean;
  /** A payload that claims a web origin; the column decides, never the payload. */
  payload?: Record<string, unknown>;
};

/** Where a task's reply is read, resolved as runtime_service under row-level security (#540). */
describe.skipIf(!DATABASE_URL)('reply surface at task start (postgres)', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const userId = ulid();
  const otherUserId = ulid();
  const agentId = ulid();

  const as = (user: string, sql: string, params: unknown[] = []): Promise<pg.QueryResult> =>
    withUserContext(admin, user, (c) => c.query(sql, params));

  beforeAll(async () => {
    for (const u of [userId, otherUserId]) {
      await as(u, 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, `rs-${u}`]);
    }
    await as(
      userId,
      `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
      [agentId, userId],
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const task = async (seed: Seed): Promise<string> => {
    const [eventId, taskId] = [ulid(), ulid()];
    const payload = seed.payload ?? { threadId: ulid(), text: 'hi' };
    await as(userId, INSERT_EVENT, [
      ...[eventId, seed.type ?? 'message.received', JSON.stringify(payload), userId],
      ...[seed.source ?? 'web-app', seed.trust ?? 'user'],
    ]);
    const routineId = seed.routine === true ? ulid() : null;
    await as(userId, INSERT_TASK, [
      ...[taskId, agentId, userId, eventId, routineId, seed.unattended === true, `task-${taskId}`],
    ]);
    return taskId;
  };
  const surfaceOf = (taskId: string | undefined, user = userId) =>
    replySurface(runtime, { userId: user, taskId });

  it(
    'is web for a user message from the web app',
    async () => expect(await surfaceOf(await task({}))).toEqual({ replySurface: 'web' }),
    TIMEOUT_MS,
  );

  it.each(['slack', 'teams', 'email', 'sms'])(
    'is channel for a user message from %s',
    async (source) => {
      expect(await surfaceOf(await task({ source }))).toEqual({ replySurface: 'channel' });
    },
    TIMEOUT_MS,
  );

  it(
    'is channel, not web, for a slack message whose payload claims the web app: the column decides',
    async () => {
      const payload = { threadId: ulid(), text: 'hi', source: 'web-app', channel: undefined };
      const id = await task({ source: 'slack', payload });
      expect(await surfaceOf(id)).toEqual({ replySurface: 'channel' });
    },
    TIMEOUT_MS,
  );

  it.each<[string, Seed]>([
    ['an agent message', { type: 'agent.message', source: 'agent-runtime', trust: 'system' }],
    ['a web-app event that is not user-trusted', { trust: 'system' }],
    ['an unknown source', { source: 'test' }],
    ['an unattended task', { unattended: true }],
    ['a routine run', { routine: true }],
  ])(
    'is unset for %s',
    async (_name, seed) => {
      expect(await surfaceOf(await task(seed))).toEqual({});
    },
    TIMEOUT_MS,
  );

  it(
    'is unset with no task id, an unknown task, and another tenant asking for the task',
    async () => {
      const id = await task({});
      expect(await surfaceOf(undefined)).toEqual({});
      expect(await surfaceOf(ulid())).toEqual({});
      expect(await surfaceOf(id, otherUserId)).toEqual({});
    },
    TIMEOUT_MS,
  );
});
