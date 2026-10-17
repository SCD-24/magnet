import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { cronTick } from './loops.js';
import { syncTriggers } from './sync.js';
import type { TriggerSourcesClient } from './sync.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const SKIPPED = 'routine.run.skipped';
const HOUR = 3_600_000;

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

describe.skipIf(!DATABASE_URL)('routine run caps against postgres', () => {
  // Seeding runs as the owner; the scheduler under test as scheduler_service.
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('connect', (c) => void c.query('SET ROLE scheduler_service'));
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await admin.query('DELETE FROM scheduling.routine WHERE user_id = ANY($1::text[])', [users]);
    await admin.query('DELETE FROM scheduling."trigger" WHERE user_id = ANY($1::text[])', [users]);
    await Promise.all([admin.end(), pool.end()]);
  });

  const hourly = async (userId: string): Promise<string> => {
    const id = ulid();
    users.push(userId);
    await admin.query(
      `INSERT INTO scheduling.routine
         (id, user_id, agent_id, name, kind, cron, timezone, prompt, enabled)
       VALUES ($1, $2, $3, 'r', 'schedule', '0 * * * *', 'UTC', 'run the routine', true)`,
      [id, userId, ulid()],
    );
    return id;
  };

  const sync = (now: Date) => syncTriggers({ pool, logger, registry: none, now: () => now });

  const tasks = async (userId: string) =>
    (
      await admin.query<{ id: string; routine_id: string | null; status: string }>(
        'SELECT id, routine_id, status FROM runtime.task WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows;

  const skipped = async (userId: string) =>
    (
      await admin.query<{ payload: Record<string, unknown>; trust: string; source: string }>(
        'SELECT payload, trust, source FROM event_log.event WHERE user_id = $1 AND type = $2 ORDER BY id',
        [userId, SKIPPED],
      )
    ).rows;
  const reasons = async (userId: string) => (await skipped(userId)).map((e) => e.payload['reason']);

  /** Seed finished routine tasks whose ULID time is each age (ms) before `at`. */
  const seedRuns = async (userId: string, routineId: string, at: Date, ages: number[]) => {
    for (const age of ages) {
      await admin.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status, routine_id)
         VALUES ($1, $2, $3, 'normal', 0, 'done', $4)`,
        [ulid(at.getTime() - age), ulid(), userId, routineId],
      );
    }
  };

  it(
    'skips the 49th run of a routine within 24h, then fires again once runs age out',
    async () => {
      const userId = ulid();
      const id = await hourly(userId);
      await sync(new Date('2025-06-01T10:30:00Z'));
      const start = vi.fn().mockResolvedValue({});
      const at = (iso: string) => ({
        pool,
        logger,
        temporal: { workflow: { start } },
        now: () => new Date(iso),
      });
      // 47 runs in the last 24h (all under 23h old) -> the next fire is the 48th.
      const ages = Array.from({ length: 47 }, (_, i) => (i % 23) * HOUR + 60_000 * (i + 1));
      await seedRuns(userId, id, new Date('2025-06-01T11:00:10Z'), ages);
      await cronTick(at('2025-06-01T11:00:10Z'));
      const [fired] = (await tasks(userId)).filter((t) => t.status === 'queued');
      expect(fired).toBeDefined();
      expect(await tasks(userId)).toHaveLength(48);
      expect(await reasons(userId)).toEqual([]);

      // 49th: the routine is idle again but the cap is reached -> no task, cap_routine skip.
      await admin.query("UPDATE runtime.task SET status = 'done' WHERE id = $1", [fired?.id]);
      await cronTick(at('2025-06-01T12:00:10Z'));
      expect(await tasks(userId)).toHaveLength(48);
      expect(await reasons(userId)).toEqual(['cap_routine']);
      expect((await skipped(userId))[0]).toMatchObject({
        payload: { routineId: id },
        trust: 'system',
        source: 'task-scheduler',
      });
      // cronTick also fires other tests' due triggers: count only this user's starts.
      const ours = start.mock.calls.filter(
        (call) => (call[1] as { args: [{ userId: string }] }).args[0].userId === userId,
      );
      expect(ours).toHaveLength(1);

      // Two days later every seeded run is outside the window -> fires again.
      await cronTick(at('2025-06-03T12:00:10Z'));
      expect(await tasks(userId)).toHaveLength(49);
      expect(await reasons(userId)).toEqual(['cap_routine']);
    },
    TIMEOUT_MS,
  );

  it(
    'marks routine runs unattended in the workflow input',
    async () => {
      const userId = ulid();
      await hourly(userId);
      await sync(new Date('2025-06-01T10:30:00Z'));
      const start = vi.fn().mockResolvedValue({});
      const now = () => new Date('2025-06-01T11:00:10Z');
      await cronTick({ pool, logger, temporal: { workflow: { start } }, now });
      const ours = start.mock.calls.filter(
        (call) => (call[1] as { args: [{ userId: string }] }).args[0].userId === userId,
      );
      expect(ours).toHaveLength(1);
      expect((ours[0]?.[1] as { args: [{ unattended?: boolean }] }).args[0].unattended).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'caps a user across routines with cap_user and leaves other users unaffected',
    async () => {
      const userId = ulid();
      const other = ulid();
      const a = await hourly(userId);
      await hourly(userId);
      const c = await hourly(other);
      await sync(new Date('2025-06-01T10:30:00Z'));
      const fireAt = new Date('2025-06-01T11:00:10Z');
      await seedRuns(userId, a, fireAt, [HOUR, 2 * HOUR]);
      await seedRuns(other, c, fireAt, [HOUR, 2 * HOUR]);
      const deps = {
        pool,
        logger,
        temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
        now: () => fireAt,
        userRoutineMaxRunsPerDay: 3,
      };
      await cronTick(deps);
      // Two seeded + one new = 3: the user's second routine hits cap_user.
      const userTasks = await tasks(userId);
      expect(userTasks.filter((t) => t.status === 'queued')).toHaveLength(1);
      expect(userTasks).toHaveLength(3);
      expect(await reasons(userId)).toEqual(['cap_user']);
      // The other user has 2 seeded + 1 new, untouched by the first user's cap.
      expect(await tasks(other)).toHaveLength(3);
      expect(await reasons(other)).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
