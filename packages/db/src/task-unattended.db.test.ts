import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { fixture } from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const url = process.env['DATABASE_URL'] ?? '';
const U = fixture('C');
const T = fixture('D');
const T2 = fixture('E');

async function insertTask(c: pg.Client, id: string, unattended?: boolean): Promise<void> {
  await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
  await c.query('SET LOCAL ROLE runtime_owner');
  if (unattended === undefined) {
    await c.query(
      `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
       VALUES ($1, $2, $2, 'normal', 0)`,
      [id, U],
    );
  } else {
    await c.query(
      `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, unattended)
       VALUES ($1, $2, $2, 'normal', 0, $3)`,
      [id, U, unattended],
    );
  }
  await c.query('RESET ROLE');
}

describe.skipIf(!url)('runtime.task.unattended (integration)', () => {
  it('defaults to false and task_principal returns the stored value', async () => {
    await migrate(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN');
      await insertTask(c, T);
      await insertTask(c, T2, true);
      const col = await c.query(
        `SELECT t.id, t.unattended FROM runtime.task t WHERE t.id = ANY($1)`,
        [[T, T2]],
      );
      expect(Object.fromEntries(col.rows.map((r) => [r.id, r.unattended]))).toEqual({
        [T]: false,
        [T2]: true,
      });
      await c.query("SELECT set_config('app.user_id', '', true)");
      await c.query('SET LOCAL ROLE policy_owner');
      const off = await c.query('SELECT unattended FROM policy.task_principal($1)', [T]);
      const on = await c.query('SELECT unattended FROM policy.task_principal($1)', [T2]);
      expect(off.rows).toEqual([{ unattended: false }]);
      expect(on.rows).toEqual([{ unattended: true }]);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });

  it('task_principal keeps its owner and grants', async () => {
    await migrate(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const meta = await c.query(
        `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
                has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner_exec,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                has_schema_privilege('runtime_owner', 'policy', 'CREATE') AS can_create
         FROM pg_proc p WHERE p.oid = 'policy.task_principal(public.ulid)'::regprocedure`,
      );
      expect(meta.rows).toEqual([
        {
          owner: 'runtime_owner',
          definer: true,
          policy_owner_exec: true,
          public_exec: false,
          can_create: false,
        },
      ]);
    } finally {
      await c.end();
    }
  });
});
