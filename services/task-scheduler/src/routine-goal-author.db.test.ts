import { createLogger } from '@magnet/service-kit';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { cronTick } from './loops.js';
import { createSeed, execAs, insertRoutine, purge, setTaskStatus } from './routines-seed.js';
import { syncTriggers } from './sync.js';
import type { TriggerSourcesClient } from './sync.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const SYNC_AT = new Date('2025-06-01T10:30:00Z');
const FIRE_AT = new Date('2025-06-01T11:00:10Z');
const LATER_FIRE_AT = new Date('2025-06-01T12:00:10Z');

const none: TriggerSourcesClient = {
  listTriggerSources: () => Promise.resolve({ sources: [], nextPageToken: '' }),
};

describe.skipIf(!DATABASE_URL)('goal author of a routine task (postgres, #897)', () => {
  const seed = createSeed(DATABASE_URL ?? '');
  const pool = seed.scheduler;
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await purge(seed, users);
    await seed.close();
  });

  const sync = () => syncTriggers({ pool, logger, registry: none, now: () => SYNC_AT });

  const fire = async (at: Date): Promise<void> => {
    const start = vi.fn().mockResolvedValue({});
    await cronTick({ pool, logger, temporal: { workflow: { start } }, now: () => at });
  };

  const taskAuthors = async (userId: string) =>
    (
      await execAs<{ goal: string; goal_author: string | null }>(
        seed.reader,
        userId,
        'SELECT goal, goal_author FROM runtime.task WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows;

  const newUser = (): string => {
    const userId = ulid();
    users.push(userId);
    return userId;
  };

  it(
    'a user-written routine fires a task whose goal author is user',
    async () => {
      const userId = newUser();
      await insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *', prompt: 'digest' });
      await sync();
      await fire(FIRE_AT);
      expect(await taskAuthors(userId)).toEqual([{ goal: 'digest', goal_author: 'user' }]);
    },
    TIMEOUT_MS,
  );

  it(
    'an agent-written routine fires a task whose goal author is that agent',
    async () => {
      const userId = newUser();
      const agentId = ulid();
      const promptAuthor = `agent:${agentId}`;
      await insertRoutine(seed, { userId, agentId, cron: '0 * * * *', prompt: 'x', promptAuthor });
      await sync();
      await fire(FIRE_AT);
      expect(await taskAuthors(userId)).toEqual([{ goal: 'x', goal_author: promptAuthor }]);
    },
    TIMEOUT_MS,
  );

  it(
    'the sync follows a change of author even when the prompt text is unchanged',
    async () => {
      const userId = newUser();
      const agentId = ulid();
      const promptAuthor = `agent:${agentId}`;
      const spec = { userId, agentId, cron: '0 * * * *', prompt: 'same text' };
      const routineId = await insertRoutine(seed, { ...spec, promptAuthor });
      await sync();
      await execAs(
        seed.routines,
        userId,
        `UPDATE scheduling.routine SET prompt_author = 'user' WHERE id = $1`,
        [routineId],
      );
      await sync();
      await fire(FIRE_AT);
      expect(await taskAuthors(userId)).toEqual([{ goal: 'same text', goal_author: 'user' }]);
    },
    TIMEOUT_MS,
  );

  it(
    'a trigger written before the column existed fires a task with no goal author',
    async () => {
      const userId = newUser();
      await insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *' });
      await sync();
      // As the trigger of a routine synced before 0226: the author column is NULL.
      await execAs(
        pool,
        userId,
        `UPDATE scheduling."trigger" SET goal_author = NULL WHERE user_id = $1`,
        [userId],
      );
      await fire(FIRE_AT);
      expect(await taskAuthors(userId)).toEqual([{ goal: 'run the routine', goal_author: null }]);
      // The next sync fills it, so the following run is stamped.
      await setTaskStatus(seed, userId, 'done');
      await sync();
      await execAs(
        pool,
        userId,
        `UPDATE scheduling."trigger" SET next_fire_at = $2 WHERE user_id = $1`,
        [userId, LATER_FIRE_AT],
      );
      await fire(new Date(LATER_FIRE_AT.getTime() + 10_000));
      const authors = (await taskAuthors(userId)).map((t) => t.goal_author);
      expect(authors).toEqual([null, 'user']);
    },
    TIMEOUT_MS,
  );

  it(
    'filling the author of an existing trigger does not move its next fire time',
    async () => {
      const userId = newUser();
      await insertRoutine(seed, { userId, agentId: ulid(), cron: '0 * * * *' });
      await sync();
      const nextOf = async () =>
        (
          await execAs<{ next_fire_at: Date }>(
            pool,
            userId,
            `SELECT next_fire_at FROM scheduling."trigger" WHERE user_id = $1`,
            [userId],
          )
        ).rows[0]?.next_fire_at;
      const before = new Date('2025-06-01T10:15:00Z');
      await execAs(
        pool,
        userId,
        `UPDATE scheduling."trigger" SET goal_author = NULL, next_fire_at = $2 WHERE user_id = $1`,
        [userId, before],
      );
      await sync();
      expect(await nextOf()).toEqual(before);
    },
    TIMEOUT_MS,
  );
});
