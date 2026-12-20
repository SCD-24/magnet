import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { dbUrl } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import { DONE, addItem } from './__fixtures__/work-item.js';
import {
  OTHER_USER,
  OWNER,
  USER,
  WORK_ROLE,
  callWork,
  createItem,
  registerAll,
  taskOf,
} from './__fixtures__/work-item-fn.js';

const DAY = 86_400_000;
const days = (n: number) => DONE(new Date(Date.now() - n * DAY).toISOString());
const OWN = 'SELECT id FROM runtime.work_item WHERE id = ANY($1) ORDER BY id';
const NOT_FOUND = 'work_item_not_found';

async function forgeSweep(c: pg.Client): Promise<void> {
  await c.query("SELECT set_config('runtime.work_item_sweep', 'on', true)");
}

describe.skipIf(!dbUrl)(
  'done_sweep_read with the sweep flag forged on (0285, 0287, integration)',
  () => {
    it('shows no young done item and no open item of another tenant through work_item_list and work_load', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        const mine = await createItem(c);
        const task = await taskOf(c, OWNER);
        await asRole(c, 'runtime_owner', OTHER_USER);
        const open = await addItem(c, OTHER_USER);
        const young = await addItem(c, OTHER_USER, days(29));
        const old = await addItem(c, OTHER_USER, days(60));

        await forgeSweep(c);
        await asRole(c, 'runtime_owner', USER);
        expect((await c.query(OWN, [[open, young, old]])).rows).toEqual([{ id: old }]);

        const listed = await callWork(c, 'list', task, {});
        expect(listed.items.map((i: { id: string }) => i.id)).toEqual([mine.id]);
        expect(listed.truncated).toBe(false);

        for (const id of [open, young]) {
          await asRole(c, 'runtime_owner', USER);
          await c.query('SAVEPOINT load');
          await expect(
            c.query(
              'SELECT runtime.work_load($1, ROW($2, $3, $4, false, ARRAY[]::text[])::runtime.work_caller, false)',
              [id, USER, OWNER, task],
            ),
          ).rejects.toMatchObject({ message: NOT_FOUND });
          await c.query('ROLLBACK TO load');
          await asRole(c, WORK_ROLE, USER);
          await c.query('SAVEPOINT show');
          await expect(callWork(c, 'show', task, { item: id })).rejects.toMatchObject({
            message: NOT_FOUND,
          });
          await c.query('ROLLBACK TO show');
        }
      });
    });

    it('keeps the flag from showing an open or young done item of another tenant to a direct statement', async () => {
      await planTx(async (c) => {
        await registerAll(c);
        await asRole(c, 'runtime_owner', OTHER_USER);
        const open = await addItem(c, OTHER_USER);
        const young = await addItem(c, OTHER_USER, days(1));
        await forgeSweep(c);
        await asRole(c, 'runtime_owner', USER);
        expect((await c.query(OWN, [[open, young]])).rows).toEqual([]);
      });
    });

    it('has no purge_sweep_read policy left on the table (0287)', async () => {
      await planTx(async (c) => {
        const res = await c.query<{ policyname: string }>(
          `SELECT policyname FROM pg_policies
          WHERE schemaname = 'runtime' AND tablename = 'work_item' AND policyname LIKE '%sweep_read'
          ORDER BY 1`,
        );
        expect(res.rows).toEqual([{ policyname: 'done_sweep_read' }]);
      });
    });
  },
);
