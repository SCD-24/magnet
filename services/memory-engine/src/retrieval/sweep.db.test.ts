/**
 * sweep over real Postgres. Every test runs in one transaction that takes the migration lock
 * first and is rolled back (inTx of retrieval-harness.ts). Skipped without DATABASE_URL.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureUser } from './index-run.js';
import { indexOne, MAX_ATTEMPTS } from './index-write.js';
import {
  BUILTIN_SKILL,
  chunksOf,
  hasDb,
  inTx,
  openPool,
  queueOf,
  seedMemory,
  seedSkill,
  unique,
} from './retrieval-harness.js';
import { seedTurn } from './turn-harness.js';
import type { Db } from './sources.js';
import { sweep } from './sweep.js';

const NOT_RUN = { ran: false, queued: 0, relabeled: 0, retried: 0, orphans: 0 };

describe.skipIf(!hasDb)('sweep (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  const tx = (fn: (c: pg.PoolClient, user: string) => Promise<void>): Promise<void> => {
    const user = unique();
    return inTx(pool, user, (c) => fn(c, user));
  };

  it('queues a source that has no chunk and no queue row, with ON CONFLICT DO NOTHING', async () => {
    await tx(async (c, user) => {
      // Written before the state row existed: the triggers queued none of them.
      const item = await seedMemory(c, user);
      const turn = await seedTurn(c, user);
      await seedSkill(c, user, 'my-skill');
      await seedSkill(c, user, BUILTIN_SKILL);
      await ensureUser(c, user);
      const seen: string[] = [];
      const recording = {
        query: (text: string, values?: unknown[]) => (seen.push(text), c.query(text, values)),
      } as unknown as Db;

      expect(await sweep(recording, user)).toEqual({
        ran: true,
        queued: 3,
        relabeled: 0,
        retried: 0,
        orphans: 0,
      });
      expect((await queueOf(c, user)).map((q) => q.source_id).sort()).toEqual(
        [item, turn, 'my-skill'].sort(),
      );
      const inserts = seen.filter((text) => text.includes('INSERT INTO memory.index_queue'));
      // Three source anti-joins and the turn relabel step.
      expect(inserts).toHaveLength(4);
      for (const text of inserts) {
        expect(text).toContain('ON CONFLICT (user_id, source, source_id) DO NOTHING');
      }
    });
  });

  it('deletes an orphan chunk and keeps the chunk of a source that exists', async () => {
    await tx(async (c, user) => {
      await ensureUser(c, user);
      const [kept, lost] = [await seedMemory(c, user), await seedMemory(c, user)];
      for (const id of [kept, lost]) await indexOne(c, user, { source: 'memory', sourceId: id });
      // A chunk whose source row is gone without the delete trigger having seen it.
      const ghost = unique();
      await c.query('UPDATE memory.index_chunk SET source_id = $1 WHERE source_id = $2', [
        ghost,
        lost,
      ]);

      // `lost` itself now has neither a chunk nor a queue row, so it is queued again.
      expect(await sweep(c, user)).toEqual({
        ran: true,
        queued: 1,
        relabeled: 0,
        retried: 0,
        orphans: 1,
      });
      expect((await chunksOf(c, user)).map((r) => r.source_id)).toEqual([kept]);
      expect(await queueOf(c, user)).toMatchObject([{ source_id: lost }]);
    });
  });

  it('does nothing in a second sweep inside the hour', async () => {
    await tx(async (c, user) => {
      await ensureUser(c, user);
      expect((await sweep(c, user)).ran).toBe(true);
      const item = await seedMemory(c, user);
      await c.query('DELETE FROM memory.index_queue WHERE user_id = $1', [user]);

      expect(await sweep(c, user)).toEqual(NOT_RUN);
      expect(await queueOf(c, user)).toEqual([]);

      await c.query(
        `UPDATE memory.index_state SET swept_at = now() - interval '61 minutes' WHERE user_id = $1`,
        [user],
      );
      expect(await sweep(c, user)).toMatchObject({ ran: true, queued: 1 });
      expect(await queueOf(c, user)).toMatchObject([{ source_id: item }]);
    });
  });

  it('sets attempts back to 0 on a row with 5 attempts queued more than an hour ago, not on a younger one', async () => {
    await tx(async (c, user) => {
      await ensureUser(c, user);
      const rows: Array<[string, number, string]> = [
        ['old-parked', MAX_ATTEMPTS, '61 minutes'],
        ['young-parked', MAX_ATTEMPTS + 1, '59 minutes'],
        ['old-failing', MAX_ATTEMPTS - 1, '61 minutes'],
      ];
      for (const [id, attempts, age] of rows) {
        await c.query(
          `INSERT INTO memory.index_queue (user_id, source, source_id, attempts, queued_at)
           VALUES ($1, 'file', $2, $3, now() - $4::interval)`,
          [user, id, attempts, age],
        );
      }
      expect(await sweep(c, user)).toEqual({
        ran: true,
        queued: 0,
        relabeled: 0,
        retried: 1,
        orphans: 0,
      });
      expect((await queueOf(c, user)).map((q) => [q.source_id, q.attempts])).toEqual([
        ['old-failing', MAX_ATTEMPTS - 1],
        ['old-parked', 0],
        ['young-parked', MAX_ATTEMPTS + 1],
      ]);
    });
  });

  it('queues a turn whose chunks predate the web label of an incomplete turn, and only that turn', async () => {
    await tx(async (c, user) => {
      await ensureUser(c, user);
      const complete = await seedTurn(c, user, { taintComplete: true });
      const legacy = await seedTurn(c, user, { content: 'legacy', taintComplete: true });
      const partial = await seedTurn(c, user, { taint: ['file'], taintComplete: true });
      const already = await seedTurn(c, user, { content: 'web', taint: ['web'] });
      for (const id of [complete, legacy, partial, already]) {
        await indexOne(c, user, { source: 'turn', sourceId: id });
      }
      // The two turns were indexed as complete, which is what an indexer from before #169 did
      // for a NULL or false flag; the column is changed without a trigger (a turn is never updated).
      await c.query(`UPDATE history.interaction_turn SET taint_complete = NULL WHERE id = $1`, [
        legacy,
      ]);
      await c.query(`UPDATE history.interaction_turn SET taint_complete = false WHERE id = $1`, [
        partial,
      ]);
      expect(await queueOf(c, user)).toEqual([]);
      expect((await chunksOf(c, user, legacy)).map((r) => r.trust)).toEqual(['trusted']);

      expect(await sweep(c, user)).toMatchObject({ ran: true, queued: 0, relabeled: 2 });
      expect((await queueOf(c, user)).map((q) => q.source_id).sort()).toEqual(
        [legacy, partial].sort(),
      );
      for (const id of [legacy, partial]) {
        await indexOne(c, user, { source: 'turn', sourceId: id });
      }

      expect(await chunksOf(c, user, legacy)).toMatchObject([
        { trust: 'untrusted', taint: ['web'] },
      ]);
      expect(await chunksOf(c, user, partial)).toMatchObject([
        { trust: 'untrusted', taint: ['file', 'web'] },
      ]);
      expect(await chunksOf(c, user, complete)).toMatchObject([{ trust: 'trusted', taint: [] }]);
      expect(await chunksOf(c, user, already)).toMatchObject([
        { trust: 'untrusted', taint: ['web'] },
      ]);

      // Nothing is left to relabel: the next sweep queues nothing.
      await c.query(
        `UPDATE memory.index_state SET swept_at = now() - interval '61 minutes' WHERE user_id = $1`,
        [user],
      );
      expect(await sweep(c, user)).toEqual({
        ran: true,
        queued: 0,
        relabeled: 0,
        retried: 0,
        orphans: 0,
      });
      expect(await queueOf(c, user)).toEqual([]);
    });
  });
});
