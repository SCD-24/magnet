import { createLogger } from '@magnet/service-kit';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { cronTick } from './loops.js';
import {
  createSeed,
  execAs,
  insertRoutine,
  insertRuns,
  purge,
  setTaskStatus,
} from './routines-seed.js';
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
  // Fixtures go through the service roles (see routines-seed.ts); the scheduler under test runs
  // as scheduler_service.
  const seed = createSeed(DATABASE_URL ?? '');
  const pool = seed.scheduler;
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await purge(seed, users);
    await seed.close();
  });

  const hourly = (userId: string): Promise<string> => {
    users.push(userId);
    return insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *' });
  };

  const sync = (now: Date) => syncTriggers({ pool, logger, registry: none, now: () => now });

  const tasks = async (userId: string) =>
    (
      await execAs<{ id: string; routine_id: string | null; status: string }>(
        seed.reader,
        userId,
        'SELECT id, routine_id, status FROM runtime.task WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows;

  const skipped = async (userId: string) =>
    (
      await execAs<{ payload: Record<string, unknown>; trust: string; source: string }>(
        seed.reader,
        userId,
        'SELECT payload, trust, source FROM event_log.event WHERE user_id = $1 AND type = $2 ORDER BY id',
        [userId, SKIPPED],
      )
    ).rows;
  const reasons = async (userId: string) => (await skipped(userId)).map((e) => e.payload['reason']);

  const seedRuns = (userId: string, routineId: string, at: Date, ages: number[]) =>
    insertRuns(seed, userId, routineId, at, ages);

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
      await setTaskStatus(seed, userId, 'done', { id: fired?.id });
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
