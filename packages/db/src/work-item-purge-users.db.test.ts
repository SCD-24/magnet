import { describe, expect, it } from 'vitest';
import { A, B, dbUrl, expectDenied, PG_INSUFFICIENT_PRIVILEGE } from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import { DONE, addItem, THIRTY_DAYS } from './__fixtures__/work-item.js';

const USERS =
  "SELECT user_id FROM runtime.work_item_purge_users('30 days', 500, NULL) WHERE user_id = ANY($1)";
const PURGE_DONE = 'SELECT runtime.purge_done_work_items($1::interval) AS n';
const DAY = 86_400_000;
const days = (n: number) => DONE(new Date(Date.now() - n * DAY).toISOString());

describe.skipIf(!dbUrl)('work_item_purge_users (0285, integration)', () => {
  it('lists, across tenants and as ids only, the users with a done item older than 30 days', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', B);
      await addItem(c, B, days(31));
      await addItem(c, B, days(90));
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, days(29));
      await addItem(c, A, { state: 'waiting' });
      // Called by the runtime with no tenant, or with another one: the same answer.
      await asRole(c, 'runtime_service', A);
      const both = await c.query(USERS, [[A, B]]);
      expect(both.rows).toEqual([{ user_id: B }]);
      expect(both.fields.map((f) => f.name)).toEqual(['user_id']);
      await asRole(c, 'runtime_service', '');
      expect((await c.query(USERS, [[A, B]])).rows).toEqual([{ user_id: B }]);
      // Once A has an item past 30 days too, both are listed, in id order and once each.
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, days(45));
      await asRole(c, 'runtime_service', B);
      expect((await c.query(USERS, [[A, B]])).rows).toEqual(
        [A, B].sort().map((user_id) => ({ user_id })),
      );
    });
  });

  it('stops listing a user once purge_done_work_items has run in that tenant', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, days(40));
      await asRole(c, 'runtime_owner', B);
      await addItem(c, B, days(40));
      await asRole(c, 'runtime_service', A);
      expect((await c.query(PURGE_DONE, [THIRTY_DAYS])).rows).toEqual([{ n: 1 }]);
      const left = await c.query(USERS, [[A, B]]);
      expect(left.rows).toEqual([{ user_id: B }]);
    });
  });

  it('is closed to every other role, and leaves the table itself unreadable to runtime_service', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      await addItem(c, A, days(60));
      for (const role of ['agent_worker_work_item', 'agent_worker_plan']) {
        await asRole(c, role, A);
        await expectDenied(
          c,
          "SELECT user_id FROM runtime.work_item_purge_users('30 days', 500, NULL)",
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
      await asRole(c, 'runtime_service', A);
      await expectDenied(c, 'SELECT id FROM runtime.work_item', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('is a definer function owned by runtime_owner whose cross-tenant read is not open to other statements', async () => {
    await planTx(async (c) => {
      const fn = await c.query(
        `SELECT pg_get_userbyid(proowner) AS owner, prosecdef,
                has_function_privilege('runtime_service', oid, 'EXECUTE') AS service,
                has_function_privilege('public', oid, 'EXECUTE') AS pub
           FROM pg_proc WHERE oid = 'runtime.work_item_purge_users(interval,integer,public.ulid)'::regprocedure`,
      );
      expect(fn.rows).toEqual([
        { owner: 'runtime_owner', prosecdef: true, service: true, pub: false },
      ]);
      // Outside the function the policy admits nothing: as runtime_owner, tenant A sees none of B's
      // rows. With the setting set by hand (any role can; it is a guard, not the boundary) only
      // done items older than 30 days of another tenant become visible, never open or young ones.
      await asRole(c, 'runtime_owner', B);
      const open = await addItem(c, B, { state: 'waiting' });
      const old = await addItem(c, B, days(60));
      await asRole(c, 'runtime_owner', A);
      const own = 'SELECT id FROM runtime.work_item WHERE id = ANY($1)';
      expect((await c.query(own, [[open, old]])).rows).toEqual([]);
      await c.query("SELECT set_config('runtime.work_item_sweep', 'on', true)");
      expect((await c.query(own, [[open, old]])).rows).toEqual([{ id: old }]);
      // The lister sets its setting for its own duration only: after a call, in the same
      // transaction, another tenant's old done row is hidden again.
      await c.query("SELECT set_config('runtime.work_item_sweep', '', true)");
      await asRole(c, 'runtime_service', A);
      await c.query(USERS, [[A, B]]);
      expect(
        (await c.query("SELECT current_setting('runtime.work_item_sweep', true) AS v")).rows,
      ).toEqual([{ v: '' }]);
      await asRole(c, 'runtime_owner', A);
      expect((await c.query(own, [[open, old]])).rows).toEqual([]);
      // A value the caller had set is put back as it was, not cleared (and not left on).
      await c.query("SELECT set_config('runtime.work_item_sweep', 'caller', true)");
      await c.query("SELECT user_id FROM runtime.work_item_purge_users('30 days', 500, NULL)");
      expect(
        (await c.query("SELECT current_setting('runtime.work_item_sweep', true) AS v")).rows,
      ).toEqual([{ v: 'caller' }]);
      await c.query("SELECT set_config('runtime.work_item_sweep', '', true)");
      const policies = await c.query(
        `SELECT cmd, roles::text[] AS roles FROM pg_policies
          WHERE schemaname = 'runtime' AND tablename = 'work_item' AND policyname = 'done_sweep_read'`,
      );
      expect(policies.rows).toEqual([{ cmd: 'SELECT', roles: ['runtime_owner'] }]);
    });
  });
});
