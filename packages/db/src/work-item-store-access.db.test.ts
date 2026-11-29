import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { asRole, planTx } from './__fixtures__/plan.js';
import {
  OWNER,
  PG_FK_VIOLATION,
  STORE_FILE,
  TABLES,
  THIRD,
  accessRow,
  addItem,
  count,
  countOf,
  expectInsertRefused,
  factRow,
  insert,
  itemRow,
} from './__fixtures__/work-item.js';

describe.skipIf(!dbUrl)('runtime work-item store access (0260, integration)', () => {
  it('refuses a child row of an unknown item and cascades an item delete to both child tables', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const missing = randomUlid();
      await expectInsertRefused(c, 'work_item_access', accessRow(A, missing), PG_FK_VIOLATION);
      await expectInsertRefused(c, 'work_item_fact', factRow(A, missing), PG_FK_VIOLATION);
      const item = await addItem(c, A);
      const kept = await addItem(c, A);
      await insert(c, 'work_item_access', accessRow(A, item));
      await insert(c, 'work_item_fact', factRow(A, item));
      await insert(c, 'work_item_access', accessRow(A, kept));
      await insert(c, 'work_item_fact', factRow(A, kept));
      await c.query('DELETE FROM runtime.work_item WHERE id = $1', [item]);
      expect(await countOf(c, 'work_item_access', item)).toBe(0);
      expect(await countOf(c, 'work_item_fact', item)).toBe(0);
      expect(await countOf(c, 'work_item_access', kept)).toBe(1);
      expect(await countOf(c, 'work_item_fact', kept)).toBe(1);
    });
  });

  it('refuses a child row that names another user’s item, and one that claims the other user', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', B);
      const theirs = await addItem(c, B);
      await insert(c, 'work_item_access', accessRow(B, theirs));
      await asRole(c, 'runtime_owner', A);
      const own = await addItem(c, A);
      // User A's own user_id with user B's item: the composite foreign key finds no (item, A) pair.
      // A fresh agent_id: B's row already holds (theirs, OTHER) and the primary key would answer first.
      const probe = accessRow(A, theirs, { agent_id: randomUlid() });
      await expectInsertRefused(c, 'work_item_access', probe, PG_FK_VIOLATION);
      await expectInsertRefused(c, 'work_item_fact', factRow(A, theirs), PG_FK_VIOLATION);
      // User B's user_id from A's context: row-level security refuses it.
      const denied = PG_INSUFFICIENT_PRIVILEGE;
      await expectInsertRefused(c, 'work_item_access', accessRow(B, theirs), denied);
      await expectInsertRefused(c, 'work_item_fact', factRow(B, theirs), denied);
      // The same rows against A's own item are fine, and nothing was written to B's item.
      await insert(c, 'work_item_access', accessRow(A, own));
      await insert(c, 'work_item_fact', factRow(A, own));
      await asRole(c, 'runtime_owner', B);
      expect(await countOf(c, 'work_item_access', theirs)).toBe(1);
      expect(await countOf(c, 'work_item_fact', theirs)).toBe(0);
    });
  });

  it('isolates the three tables by tenant, for the owner too (FORCE RLS)', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      await insert(c, 'work_item_access', accessRow(A, item));
      await insert(c, 'work_item_fact', factRow(A, item));
      expect(
        await count(
          c,
          'SELECT count(*)::int AS n FROM pg_class WHERE relname = ANY($1) AND relrowsecurity AND relforcerowsecurity',
          [TABLES],
        ),
      ).toBe(3);
      await asRole(c, 'runtime_owner', B);
      for (const table of TABLES) expect(await countOf(c, table)).toBe(0);
      const upd = await c.query("UPDATE runtime.work_item SET title = 't' WHERE id = $1", [item]);
      expect(upd.rowCount).toBe(0);
      const del = await c.query('DELETE FROM runtime.work_item WHERE id = $1', [item]);
      expect(del.rowCount).toBe(0);
      // B cannot write a row of A, nor a child row under A's item.
      await expectInsertRefused(c, 'work_item', itemRow(A), '42501');
      await expectInsertRefused(
        c,
        'work_item_access',
        accessRow(A, item, { agent_id: THIRD }),
        '42501',
      );
      await expectInsertRefused(c, 'work_item_fact', factRow(A, item, { claim: 'x' }), '42501');
      await asRole(c, 'runtime_owner', A);
      for (const table of TABLES) expect(await countOf(c, table)).toBe(1);
    });
  });

  it('gives the agent worker roles and runtime_service no table privilege', async () => {
    await planTx(async (c) => {
      await asRole(c, 'runtime_owner', A);
      const item = await addItem(c, A);
      for (const role of ['agent_worker_work_item', 'runtime_service', 'agent_worker_plan']) {
        await asRole(c, role, A);
        for (const table of TABLES) {
          await expectDenied(c, `SELECT 1 FROM runtime.${table}`, [], PG_INSUFFICIENT_PRIVILEGE);
          await expectDenied(c, `DELETE FROM runtime.${table}`, [], PG_INSUFFICIENT_PRIVILEGE);
        }
        await expectInsertRefused(c, 'work_item', itemRow(A), PG_INSUFFICIENT_PRIVILEGE);
        await expectInsertRefused(
          c,
          'work_item_access',
          accessRow(A, item),
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectInsertRefused(c, 'work_item_fact', factRow(A, item), PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'UPDATE runtime.work_item SET title = $1',
          ['t'],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
      // No privilege of any kind on the three tables is recorded for any role but the owner.
      await c.query('RESET ROLE');
      const acl = await c.query<{ grantee: string }>(
        `SELECT DISTINCT a.grantee::regrole::text AS grantee
           FROM pg_class t
           CROSS JOIN LATERAL aclexplode(coalesce(t.relacl, acldefault('r', t.relowner))) a
          WHERE t.relnamespace = 'runtime'::regnamespace AND t.relname = ANY($1)
            AND a.grantee <> t.relowner`,
        [TABLES],
      );
      expect(acl.rows).toEqual([]);
    });
  });

  it('makes agent_worker_work_item a NOLOGIN role that executes only the seven worker functions, held by the dev worker login', async (ctx) => {
    await planTx(async (c) => {
      const role = await c.query<{ rolcanlogin: boolean; rolsuper: boolean }>(
        "SELECT rolcanlogin, rolsuper FROM pg_roles WHERE rolname = 'agent_worker_work_item'",
      );
      expect(role.rows).toEqual([{ rolcanlogin: false, rolsuper: false }]);
      const fns = await c.query(
        `SELECT p.proname FROM pg_proc p
          WHERE p.pronamespace = 'runtime'::regnamespace
            AND has_function_privilege('agent_worker_work_item', p.oid, 'EXECUTE')
            AND p.proname ~ 'work_item'
          ORDER BY 1`,
      );
      // 0261 and 0262 add the worker functions (ADR 0003 WP2); nothing else, no helper, no snapshot.
      const workerFns = ['create', 'fact', 'handoff', 'list', 'show', 'state', 'update'];
      expect(fns.rows).toEqual(workerFns.map((n) => ({ proname: 'work_item_' + n })));
      const login = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker'");
      if (login.rowCount === 0) {
        // The migration grants the role only where the dev login exists (a bare CI database has none).
        ctx.skip('magnet_agent_worker is absent: membership of agent_worker_work_item not checked');
      }
      const member = await c.query(
        "SELECT pg_has_role('magnet_agent_worker', 'agent_worker_work_item', 'USAGE') AS ok",
      );
      expect(member.rows).toEqual([{ ok: true }]);
    });
  });

  it('adds work_item_id and work_item_rev to runtime.task, nullable, without a foreign key', async () => {
    await planTx(async (c) => {
      const cols = await c.query(
        `SELECT column_name, data_type, domain_name, is_nullable FROM information_schema.columns
          WHERE table_schema = 'runtime' AND table_name = 'task'
            AND column_name IN ('work_item_id', 'work_item_rev') ORDER BY column_name`,
      );
      expect(cols.rows).toEqual([
        { column_name: 'work_item_id', data_type: 'text', domain_name: 'ulid', is_nullable: 'YES' },
        {
          column_name: 'work_item_rev',
          data_type: 'integer',
          domain_name: null,
          is_nullable: 'YES',
        },
      ]);
      const fk = await c.query(
        `SELECT 1 FROM pg_constraint WHERE conrelid = 'runtime.task'::regclass AND contype = 'f'
            AND (SELECT array_agg(attname::text) FROM pg_attribute
                   WHERE attrelid = conrelid AND attnum = ANY(conkey)) && ARRAY['work_item_id']`,
      );
      expect(fk.rowCount).toBe(0);
      const idx = await c.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'runtime' AND indexname = 'task_work_item_idx'",
      );
      expect(idx.rows[0]?.indexdef).toContain('(work_item_id) WHERE (work_item_id IS NOT NULL)');
      await asRole(c, 'runtime_owner', A);
      const task = randomUlid();
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, work_item_id, work_item_rev)
         VALUES ($1, $2, $3, 'normal', 0, $4, 3)`,
        [task, OWNER, A, randomUlid()],
      );
      expect(
        await count(
          c,
          'SELECT count(*)::int AS n FROM runtime.task WHERE id = $1 AND work_item_rev = 3',
          [task],
        ),
      ).toBe(1);
    });
  });

  it('removes a deleted user’s items with their facts and access rows, and only theirs', async () => {
    await planTx(async (c) => {
      for (const id of [A, B]) {
        await c.query('RESET ROLE');
        await asTenant(c, id);
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `wi-${id}`,
        ]);
        await asRole(c, 'runtime_owner', id);
        const item = await addItem(c, id);
        await insert(c, 'work_item_access', accessRow(id, item));
        await insert(c, 'work_item_fact', factRow(id, item));
      }
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      await asRole(c, 'runtime_owner', A);
      for (const table of TABLES) expect(await countOf(c, table)).toBe(0);
      await asRole(c, 'runtime_owner', B);
      for (const table of TABLES) expect(await countOf(c, table)).toBe(1);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, STORE_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
