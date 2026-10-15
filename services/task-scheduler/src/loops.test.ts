import { withUserContext } from '@magnet/db';
import { saveCursor } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createLoop, cronTick, eventDrain } from './loops.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const HOUR_MS = 3_600_000;
const INTERVAL_MS = 100;

describe.skipIf(!DATABASE_URL)('loops against postgres', () => {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('connect', (c) => void c.query('SET ROLE scheduler_service'));
  const logger = createLogger('test', 'silent');

  afterAll(async () => {
    await pool.end();
  });

  const seed = async (
    userId: string,
    kind: 'schedule' | 'event',
    spec: unknown,
    nextFireAt: Date | null,
  ): Promise<string> => {
    const id = ulid();
    await withUserContext(pool, userId, (c) =>
      c.query(
        `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at)
         VALUES ($1, $2, $3, 1, $4, $5, 'g', $6)`,
        [id, userId, ulid(), kind, JSON.stringify(spec), nextFireAt],
      ),
    );
    return id;
  };

  const taskCount = (userId: string) =>
    withUserContext(pool, userId, async (c) => {
      const res = await c.query('SELECT 1 FROM runtime.task WHERE user_id = $1', [userId]);
      return res.rowCount ?? 0;
    });

  const insertEvent = (userId: string, type: string, source: string, trust: string) =>
    // The scheduler may only insert system/task-scheduler events, so seed external ones as owner.
    withUserContext(pool, userId, async (c) => {
      const id = ulid();
      await c.query('RESET ROLE');
      await c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, $6)`,
        [id, type, JSON.stringify({ folder: 'inbox' }), userId, source, trust],
      );
      await c.query('SET ROLE scheduler_service');
      return id;
    });

  const okStart = () => vi.fn().mockResolvedValue({});

  it(
    'cron fires a due trigger once per tick and not again until next_fire_at',
    async () => {
      const userId = ulid();
      await seed(userId, 'schedule', { schedule: '0 * * * *' }, new Date(Date.now() - HOUR_MS));
      const start = okStart();
      const deps = { pool, logger, temporal: { workflow: { start } } };
      expect(await cronTick(deps)).toBeGreaterThanOrEqual(1);
      expect(await cronTick(deps)).toBe(0);
      expect(await taskCount(userId)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a matching external event fires once even when drained twice; internal events never fire',
    async () => {
      const userId = ulid();
      await seed(userId, 'event', { type: 'ext.ping', match: { folder: 'inbox' } }, null);
      await seed(userId, 'event', { type: 'task.created' }, null);
      const cursorName = `test-${ulid()}`;
      await saveCursor(pool, cursorName, ulid());
      await insertEvent(userId, 'ext.ping', 'web', 'user');
      await insertEvent(userId, 'task.created', 'agent-runtime', 'system');
      const start = okStart();
      const deps = { pool, logger, cursorName, temporal: { workflow: { start } } };
      expect(await eventDrain(deps)).toBe(1);
      await eventDrain(deps);
      expect(await taskCount(userId)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it('keeps looping after a failing iteration and stop() awaits it', async () => {
    vi.useFakeTimers();
    try {
      const task = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue(undefined);
      const loop = createLoop('t', INTERVAL_MS, task, logger);
      loop.start();
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);
      expect(task.mock.calls.length).toBeGreaterThanOrEqual(2);
      await loop.stop();
      const calls = task.mock.calls.length;
      await vi.advanceTimersByTimeAsync(INTERVAL_MS * 5);
      expect(task).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it(
    'a failing fire does not stop the cron loop',
    async () => {
      const userId = ulid();
      await seed(userId, 'schedule', { schedule: '0 * * * *' }, new Date(Date.now() - HOUR_MS));
      const start = vi.fn().mockRejectedValue(new Error('temporal down'));
      const deps = { pool, logger, temporal: { workflow: { start } } };
      await expect(cronTick(deps)).resolves.toBeGreaterThanOrEqual(0);
      expect(start).toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );
});
