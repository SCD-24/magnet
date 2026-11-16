import { createLogger } from '@magnet/service-kit';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { cronTick } from './loops.js';
import { createSeed, execAs, insertRoutine, purge } from './routines-seed.js';
import { syncTriggers } from './sync.js';
import type { TriggerSourcesClient } from './sync.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

describe.skipIf(!DATABASE_URL)('runtime.task.unattended on a routine fire (postgres)', () => {
  const seed = createSeed(DATABASE_URL ?? '');
  const pool = seed.scheduler;
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await purge(seed, users);
    await seed.close();
  });

  it(
    'a routine fire creates an unattended task',
    async () => {
      const userId = ulid();
      users.push(userId);
      const routineId = await insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *' });
      await syncTriggers({
        ...{ pool, logger, registry: none },
        now: () => new Date('2025-06-01T10:30:00Z'),
      });
      const start = vi.fn().mockResolvedValue({});
      const at = new Date('2025-06-01T11:00:10Z');
      await cronTick({ pool, logger, temporal: { workflow: { start } }, now: () => at });
      const rows = (
        await execAs<{ routine_id: string | null; unattended: boolean }>(
          seed.reader,
          userId,
          'SELECT routine_id, unattended FROM runtime.task WHERE user_id = $1',
          [userId],
        )
      ).rows;
      expect(rows).toEqual([{ routine_id: routineId, unattended: true }]);
    },
    TIMEOUT_MS,
  );
});
