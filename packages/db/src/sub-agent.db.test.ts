import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { asTenant, dbUrl, fixture, inTx, randomUlid } from './__fixtures__/db.js';

const U = fixture('C');
const OTHER = fixture('J');
const INSERT_SQL = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id,
   depth, name, brief, tools_ceiling, status)
  VALUES ($1, $2, $2, $3, $4, $5, $6, $7, 'n', 'b', '["files.read"]', $8)`;
const COUNT_SQL = 'SELECT policy.running_sub_agent_count($1) AS n';
const TOTAL_SQL = 'SELECT policy.total_sub_agent_count($1) AS n';
const CLAIM_SQL = 'SELECT policy.claim_desktop($1, $2) AS ok';

/** Inserts a sub-agent as runtime_service for the current tenant; returns its child task id. */
async function spawn(
  c: pg.Client,
  root: string,
  status: string,
  depth = 1,
  parentSub: string | null = null,
): Promise<{ id: string; child: string }> {
  const id = randomUlid();
  const child = randomUlid();
  await c.query(INSERT_SQL, [id, U, root, root, child, parentSub, depth, status]);
  return { id, child };
}

describe.skipIf(!dbUrl)('runtime.sub_agent and its policy lookups (0147, integration)', () => {
  it('isolates sub-agents by tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      await c.query('SET LOCAL ROLE runtime_service');
      const root = randomUlid();
      await spawn(c, root, 'running');
      const own = await c.query('SELECT id FROM runtime.sub_agent WHERE root_task_id = $1', [root]);
      expect(own.rows).toHaveLength(1);
      await asTenant(c, OTHER);
      const other = await c.query('SELECT id FROM runtime.sub_agent WHERE root_task_id = $1', [
        root,
      ]);
      expect(other.rows).toHaveLength(0);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_reader');
      const reader = await c.query('SELECT id FROM runtime.sub_agent WHERE root_task_id = $1', [
        root,
      ]);
      expect(reader.rows).toHaveLength(0);
      await asTenant(c, U);
      const readerOwn = await c.query('SELECT id FROM runtime.sub_agent WHERE root_task_id = $1', [
        root,
      ]);
      expect(readerOwn.rows).toHaveLength(1);
    });
  });

  it('counts only running sub-agents, grandchildren included, per tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      await c.query('SET LOCAL ROLE runtime_service');
      const root = randomUlid();
      const child = await spawn(c, root, 'running');
      await spawn(c, root, 'running', 2, child.id);
      await spawn(c, root, 'completed');
      await spawn(c, root, 'failed');
      await spawn(c, randomUlid(), 'running');
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      expect((await c.query(COUNT_SQL, [root])).rows[0]).toEqual({ n: 2 });
      await asTenant(c, OTHER);
      expect((await c.query(COUNT_SQL, [root])).rows[0]).toEqual({ n: 0 });
    });
  });

  it('counts every sub-agent ever created under a root, ended and nested included, per tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      await c.query('SET LOCAL ROLE runtime_service');
      const root = randomUlid();
      const child = await spawn(c, root, 'running');
      await spawn(c, root, 'completed', 2, child.id);
      for (const ended of ['completed', 'failed', 'timed_out', 'cancelled']) {
        await spawn(c, root, ended);
      }
      await spawn(c, randomUlid(), 'running');
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      expect((await c.query(TOTAL_SQL, [root])).rows[0]).toEqual({ n: 6 });
      expect((await c.query(COUNT_SQL, [root])).rows[0]).toEqual({ n: 1 });
      expect((await c.query(TOTAL_SQL, [randomUlid()])).rows[0]).toEqual({ n: 0 });
      await asTenant(c, OTHER);
      expect((await c.query(TOTAL_SQL, [root])).rows[0]).toEqual({ n: 0 });
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      await expect(c.query(TOTAL_SQL, [root])).rejects.toThrow(/permission denied/);
    });
  });

  it('looks up the ceiling of a child task', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      await c.query('SET LOCAL ROLE runtime_service');
      const root = randomUlid();
      const s = await spawn(c, root, 'running');
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      const res = await c.query('SELECT * FROM policy.task_sub_agent($1)', [s.child]);
      expect(res.rows).toEqual([
        {
          sub_agent_id: s.id,
          agent_id: U,
          depth: 1,
          root_task_id: root,
          tools_ceiling: ['files.read'],
          skills: [],
          plan_id: null,
          plan_task_id: null,
          review_id: null,
          isolation: 'none',
          workspace_path: null,
        },
      ]);
      await asTenant(c, OTHER);
      expect((await c.query('SELECT * FROM policy.task_sub_agent($1)', [s.child])).rows).toEqual(
        [],
      );
    });
  });

  it('returns the plan, plan task and review a sub-agent works on (0177)', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      await c.query('SET LOCAL ROLE runtime_service');
      const s = await spawn(c, randomUlid(), 'running');
      const plan = randomUlid();
      const review = randomUlid();
      await c.query(
        `UPDATE runtime.sub_agent SET plan_id = $2, plan_task_id = 'fix-parser', review_id = $3
          WHERE id = $1`,
        [s.id, plan, review],
      );
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      const res = await c.query(
        'SELECT plan_id, plan_task_id, review_id FROM policy.task_sub_agent($1)',
        [s.child],
      );
      expect(res.rows).toEqual([{ plan_id: plan, plan_task_id: 'fix-parser', review_id: review }]);
    });
  });

  it('claim_desktop is exclusive per root task until the holder releases', async () => {
    await inTx(async (c) => {
      await asTenant(c, U);
      const root = randomUlid();
      const a = randomUlid();
      const b = randomUlid();
      await c.query('SET LOCAL ROLE policy_owner');
      expect((await c.query(CLAIM_SQL, [root, a])).rows[0]).toEqual({ ok: true });
      expect((await c.query(CLAIM_SQL, [root, a])).rows[0]).toEqual({ ok: true });
      expect((await c.query(CLAIM_SQL, [root, b])).rows[0]).toEqual({ ok: false });
      expect((await c.query(CLAIM_SQL, [randomUlid(), b])).rows[0]).toEqual({ ok: true });
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      const del = await c.query(
        'DELETE FROM runtime.sub_agent_desktop_hold WHERE sub_agent_id = $1',
        [a],
      );
      expect(del.rowCount).toBe(1);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE policy_owner');
      expect((await c.query(CLAIM_SQL, [root, b])).rows[0]).toEqual({ ok: true });
    });
  });

  it('executes only for policy_owner and runtime_owner', async () => {
    await inTx(async (c) => {
      const res = await c.query(
        `SELECT p.proname,
                has_function_privilege('policy_owner', p.oid, 'EXECUTE') AS policy_owner,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public,
                has_function_privilege('runtime_service', p.oid, 'EXECUTE') AS runtime_service
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'policy'
            AND p.proname IN ('claim_desktop', 'task_sub_agent', 'running_sub_agent_count',
                              'total_sub_agent_count')
          ORDER BY p.proname`,
      );
      expect(res.rows).toHaveLength(4);
      for (const row of res.rows) {
        expect(row).toMatchObject({ policy_owner: true, public: false, runtime_service: false });
      }
    });
  });
});
