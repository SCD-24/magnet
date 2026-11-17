/**
 * backfillStep over real Postgres. Every test runs in one transaction that takes the migration
 * lock first and is rolled back (inTx of retrieval-harness.ts). Skipped without DATABASE_URL.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKFILL_STEP_ROWS, backfillStep } from './backfill.js';
import { ensureUser } from './index-run.js';
import {
  hasDb,
  inTx,
  openPool,
  queueOf,
  seedMemory,
  seedTurns,
  unique,
} from './retrieval-harness.js';
import type { Db } from './sources.js';

const TURNS = 1_200;

async function backfillOf(c: Db, user: string): Promise<Record<string, string> | undefined> {
  const res = await c.query<{ backfill: Record<string, string> }>(
    'SELECT backfill FROM memory.index_state WHERE user_id = $1',
    [user],
  );
  return res.rows[0]?.backfill;
}

describe.skipIf(!hasDb)('backfillStep (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  it('queues 1,200 existing turns over three steps and marks the source done', async () => {
    const user = unique();
    await inTx(pool, user, async (c) => {
      await seedTurns(c, user, TURNS);
      await ensureUser(c, user);
      expect(await queueOf(c, user)).toEqual([]);

      expect(await backfillStep(c, user)).toEqual({
        memory: 0,
        turn: BACKFILL_STEP_ROWS,
        skill: 0,
      });
      const first = await queueOf(c, user);
      expect(first).toHaveLength(BACKFILL_STEP_ROWS);
      expect(await backfillOf(c, user)).toEqual({
        memory: 'done',
        skill: 'done',
        turn: first.at(-1)!.source_id,
      });

      expect(await backfillStep(c, user)).toEqual({ turn: BACKFILL_STEP_ROWS });
      expect(await queueOf(c, user)).toHaveLength(2 * BACKFILL_STEP_ROWS);
      expect((await backfillOf(c, user))!.turn).not.toBe('done');

      expect(await backfillStep(c, user)).toEqual({ turn: TURNS - 2 * BACKFILL_STEP_ROWS });
      const all = await queueOf(c, user);
      expect(new Set(all.map((q) => q.source_id)).size).toBe(TURNS);
      expect(all.every((q) => q.source === 'turn' && q.attempts === 0)).toBe(true);
      expect(await backfillOf(c, user)).toEqual({ memory: 'done', skill: 'done', turn: 'done' });

      expect(await backfillStep(c, user)).toEqual({});
      expect(await queueOf(c, user)).toHaveLength(TURNS);
    });
  });

  it('starts a new user empty and queues nothing for a user who is not indexed', async () => {
    const user = unique();
    await inTx(pool, user, async (c) => {
      await seedMemory(c, user);
      expect(await backfillStep(c, user)).toEqual({});
      expect(await backfillOf(c, user)).toBeUndefined();
      expect(await queueOf(c, user)).toEqual([]);

      await ensureUser(c, user);
      await ensureUser(c, user);
      expect(await backfillOf(c, user)).toEqual({});
      expect(await queueOf(c, user)).toEqual([]);
    });
  });

  it('does not overwrite a queue row that is already there', async () => {
    const user = unique();
    await inTx(pool, user, async (c) => {
      const item = await seedMemory(c, user);
      await ensureUser(c, user);
      await c.query(
        `INSERT INTO memory.index_queue (user_id, source, source_id, attempts, last_error)
         VALUES ($1, 'memory', $2, 3, 'pg:57014')`,
        [user, item],
      );
      expect(await backfillStep(c, user)).toEqual({ memory: 1, turn: 0, skill: 0 });
      expect(await queueOf(c, user)).toEqual([
        { source: 'memory', source_id: item, attempts: 3, last_error: 'pg:57014' },
      ]);
    });
  });
});
