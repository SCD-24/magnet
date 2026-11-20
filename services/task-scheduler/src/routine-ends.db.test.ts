import { createLogger } from '@magnet/service-kit';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { cronTick } from './loops.js';
import { createSeed, execAs, insertRoutine, purge } from './routines-seed.js';
import { syncTriggers } from './sync.js';
import type { TriggerSourcesClient } from './sync.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const SYNC_AT = new Date('2025-06-01T10:30:00Z');
const FIRE_AT = new Date('2025-06-01T11:00:10Z');

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

describe.skipIf(!DATABASE_URL)('routine end time against postgres', () => {
  const seed = createSeed(DATABASE_URL ?? '');
  const pool = seed.scheduler;
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await purge(seed, users);
    await seed.close();
  });

  const hourly = (userId: string, endsAt: Date | null): Promise<string> => {
    users.push(userId);
    return insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *', endsAt });
  };

  const sync = (now: Date) => syncTriggers({ pool, logger, registry: none, now: () => now });

  const query = <T extends Record<string, unknown>>(
    userId: string,
    sql: string,
    from = seed.reader,
  ) => execAs<T>(from, userId, sql, [userId]).then((r) => r.rows);

  const tasks = (userId: string) =>
    query(userId, 'SELECT id FROM runtime.task WHERE user_id = $1 ORDER BY id');
  const reasons = async (userId: string) =>
    (
      await query<{ payload: Record<string, unknown> }>(
        userId,
        "SELECT payload FROM event_log.event WHERE user_id = $1 AND type = 'routine.run.skipped'",
      )
    ).map((e) => e.payload['reason']);
  const routineRows = (userId: string) =>
    query<{ enabled: boolean; ends_at: Date | null }>(
      userId,
      'SELECT enabled, ends_at FROM scheduling.routine WHERE user_id = $1',
    );
  const triggers = (userId: string) =>
    query(userId, 'SELECT id FROM scheduling."trigger" WHERE user_id = $1', pool);

  // cronTick also fires other tests' due triggers: count only this user's starts.
  const fire = async (userId: string) => {
    const start = vi.fn().mockResolvedValue({});
    await cronTick({ pool, logger, temporal: { workflow: { start } }, now: () => FIRE_AT });
    return start.mock.calls.filter(
      (call) => (call[1] as { args: [{ userId: string }] }).args[0].userId === userId,
    );
  };

  it(
    'fires a routine that ends in an hour and one with no end time',
    async () => {
      const soon = ulid();
      const open = ulid();
      await hourly(soon, new Date(FIRE_AT.getTime() + HOUR));
      await hourly(open, null);
      await sync(SYNC_AT);
      const start = vi.fn().mockResolvedValue({});
      await cronTick({ pool, logger, temporal: { workflow: { start } }, now: () => FIRE_AT });
      expect(start).toHaveBeenCalled();
      expect(await tasks(soon)).toHaveLength(1);
      expect(await tasks(open)).toHaveLength(1);
      expect(await reasons(soon)).toEqual([]);
      expect(await reasons(open)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'skips a routine that ended a minute ago and leaves its row unchanged',
    async () => {
      const userId = ulid();
      const endsAt = new Date(FIRE_AT.getTime() - MINUTE);
      await hourly(userId, endsAt);
      // A trigger that outlived the end time (synced before it passed) is still gated.
      await sync(new Date(endsAt.getTime() - HOUR));
      expect(await triggers(userId)).toHaveLength(1);
      expect(await fire(userId)).toHaveLength(0);
      expect(await tasks(userId)).toHaveLength(0);
      expect(await reasons(userId)).toEqual(['ended']);
      expect(await routineRows(userId)).toEqual([{ enabled: true, ends_at: endsAt }]);
    },
    TIMEOUT_MS,
  );

  it(
    'drops the trigger of a routine once its end time has passed',
    async () => {
      const userId = ulid();
      const endsAt = new Date(FIRE_AT.getTime() - MINUTE);
      await hourly(userId, endsAt);
      await sync(new Date(endsAt.getTime() - HOUR));
      expect(await triggers(userId)).toHaveLength(1);
      const never = ulid();
      await hourly(never, endsAt);
      const result = await sync(FIRE_AT);
      expect(result.routinesDeleted).toBeGreaterThanOrEqual(1);
      expect(await triggers(userId)).toHaveLength(0);
      expect(await triggers(never)).toHaveLength(0);
      expect(await routineRows(userId)).toEqual([{ enabled: true, ends_at: endsAt }]);
    },
    TIMEOUT_MS,
  );
});
