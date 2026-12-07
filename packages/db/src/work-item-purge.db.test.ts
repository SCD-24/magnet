import { describe, expect, it } from 'vitest';
import { A, B, dbUrl, expectDenied, PG_INSUFFICIENT_PRIVILEGE } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import {
  DONE,
  OTHER,
  OWNER,
  PURGE_AGENT,
  PURGE_DONE,
  THIRD,
  THIRTY_DAYS,
  accessRow,
  addItem,
  countOf,
  factRow,
  insert,
  type Row,
} from './__fixtures__/work-item.js';

describe.skipIf(!dbUrl)('runtime work-item purge (0260, integration)', () => {
  describe('purge_agent_work_items', () => {
    it('removes the agent’s items, access rows and references in the current tenant only', async () => {
      await planTx(async (c) => {
        await asRole(c, 'runtime_owner', B);
        const foreign = await addItem(c, B);
        await insert(c, 'work_item_access', accessRow(B, foreign, { agent_id: OWNER }));
        await asRole(c, 'runtime_owner', A);
        const owned = await addItem(c, A);
        await insert(c, 'work_item_access', accessRow(A, owned));
        await insert(c, 'work_item_fact', factRow(A, owned));
        const kept = await addItem(c, A, {
          owner_agent_id: OTHER,
          assigner_agent_id: OWNER,
          state: 'waiting',
          waiting_on_agent_id: OWNER,
        });
        await insert(c, 'work_item_access', accessRow(A, kept, { agent_id: OWNER }));
        await insert(c, 'work_item_access', accessRow(A, kept, { agent_id: THIRD }));
        await insert(c, 'work_item_fact', factRow(A, kept, { observer_agent_id: OWNER }));
        await asRole(c, 'runtime_service', A);
        expect((await c.query(PURGE_AGENT, [OWNER])).rows).toEqual([{ n: 1 }]);
        expect((await c.query(PURGE_AGENT, [OWNER])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_owner', A);
        expect((await c.query('SELECT id FROM runtime.work_item')).rows).toEqual([{ id: kept }]);
        const item = await c.query(
          'SELECT assigner_agent_id, waiting_on_agent_id, state, rev FROM runtime.work_item',
        );
        expect(item.rows).toEqual([
          // 0263: the item that waited on the purged agent opens again, and rev moves.
          { assigner_agent_id: null, waiting_on_agent_id: null, state: 'open', rev: 3 },
        ]);
        expect((await c.query('SELECT agent_id FROM runtime.work_item_access')).rows).toEqual([
          { agent_id: THIRD },
        ]);
        expect(await countOf(c, 'work_item_fact', owned)).toBe(0);
        // The deleted agent's own fact on another agent's item is history, and stays.
        expect(await countOf(c, 'work_item_fact', kept)).toBe(1);
        await asRole(c, 'runtime_owner', B);
        expect(await countOf(c, 'work_item')).toBe(1);
        expect(await countOf(c, 'work_item_access')).toBe(1);
      });
    });

    it('does nothing without a tenant and is closed to the agent worker role', async () => {
      await planTx(async (c) => {
        await asRole(c, 'runtime_owner', A);
        await addItem(c, A);
        await asRole(c, 'runtime_service', '');
        expect((await c.query(PURGE_AGENT, [OWNER])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_owner', A);
        expect(await countOf(c, 'work_item')).toBe(1);
        for (const role of ['agent_worker_work_item', 'agent_worker_plan']) {
          await asRole(c, role, A);
          await expectDenied(c, PURGE_AGENT, [OWNER], PG_INSUFFICIENT_PRIVILEGE);
          await expectDenied(c, PURGE_DONE, [THIRTY_DAYS], PG_INSUFFICIENT_PRIVILEGE);
        }
      });
    });
  });

  describe('purge_done_work_items', () => {
    it('removes only done items older than the interval, in the current tenant', async () => {
      await planTx(async (c) => {
        const days = (n: number): Row => DONE(new Date(Date.now() - n * 86_400_000).toISOString());
        await asRole(c, 'runtime_owner', B);
        const foreign = await addItem(c, B, days(90));
        await asRole(c, 'runtime_owner', A);
        const old = await addItem(c, A, days(31));
        const older = await addItem(c, A, days(400));
        const recent = await addItem(c, A, days(29));
        const open = await addItem(c, A);
        await addItem(c, A, { state: 'waiting' });
        await insert(c, 'work_item_fact', factRow(A, old));
        await insert(c, 'work_item_access', accessRow(A, old));
        await insert(c, 'work_item_fact', factRow(A, recent));
        await asRole(c, 'runtime_service', A);
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 2 }]);
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_owner', A);
        const left = (await c.query<{ id: string }>('SELECT id FROM runtime.work_item')).rows.map(
          (r) => r.id,
        );
        expect(left).toHaveLength(3);
        expect(left).toContain(recent);
        expect(left).toContain(open);
        expect(left).not.toContain(old);
        expect(left).not.toContain(older);
        expect(await countOf(c, 'work_item_fact', old)).toBe(0);
        expect(await countOf(c, 'work_item_access', old)).toBe(0);
        expect(await countOf(c, 'work_item_fact', recent)).toBe(1);
        await asRole(c, 'runtime_owner', B);
        expect((await c.query('SELECT id FROM runtime.work_item')).rows).toEqual([{ id: foreign }]);
      });
    });

    it('deletes at most 500 items per call, oldest first, and a repeat call finishes the rest (0291)', async () => {
      await planTx(async (c) => {
        await asRole(c, 'runtime_owner', A);
        // 1200 done items, done 31 to 1230 days ago (one per day, so the order is known), and one
        // young one that must stay. They are written oldest first, so a scan of the table meets
        // them in the order the batch takes them: 0291 re-ran its LIMIT 500 FOR UPDATE subquery
        // for each row of a nested-loop semi join, the rows it had already deleted dropped out
        // of each re-run, and the batch slid forward over the whole backlog (0320).
        await c.query(
          `INSERT INTO runtime.work_item (id, user_id, title, state, owner_agent_id, done_at)
           SELECT runtime.plan_new_id(), $1, 'old ' || n, 'done', $2, now() - make_interval(days => 30 + n)
           FROM generate_series(1200, 1, -1) AS n`,
          [A, OWNER],
        );
        const young = await addItem(
          c,
          A,
          DONE(new Date(Date.now() - 29 * 86_400_000).toISOString()),
        );
        await asRole(c, 'runtime_service', A);
        // Without table statistics (a fresh test table) 0291's body got the plan that re-runs its
        // subquery per row and, with the rows stored oldest first, deleted all 1200 here. After an
        // ANALYZE that plan goes away, so this catches the regression only on an unanalyzed table.
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 500 }]);
        await asRole(c, 'runtime_owner', A);
        // The 500 oldest went: the oldest remaining item was done 30 + 700 days ago.
        const oldest = await c.query<{ days: number }>(
          `SELECT round(extract(epoch FROM now() - min(done_at)) / 86400)::int AS days
             FROM runtime.work_item WHERE title <> 'Fix the parser'`,
        );
        expect(oldest.rows).toEqual([{ days: 730 }]);
        await asRole(c, 'runtime_service', A);
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 500 }]);
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 200 }]);
        expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_owner', A);
        expect((await c.query('SELECT id FROM runtime.work_item')).rows).toEqual([{ id: young }]);
      });
    });

    it('removes nothing for a NULL or negative interval or without a tenant', async () => {
      await planTx(async (c) => {
        await asRole(c, 'runtime_owner', A);
        await addItem(c, A, DONE(new Date(Date.now() - 5 * 86_400_000).toISOString()));
        await asRole(c, 'runtime_service', A);
        expect((await c.query(PURGE_DONE, [null])).rows).toEqual([{ n: 0 }]);
        expect((await c.query(PURGE_DONE, ['-1 day'])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_service', '');
        expect((await c.query(PURGE_DONE, ['0 seconds'])).rows).toEqual([{ n: 0 }]);
        await asRole(c, 'runtime_owner', A);
        expect(await countOf(c, 'work_item')).toBe(1);
      });
    });
  });
});
