import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { withUserContext } from './with-user-context.js';

const url = process.env['DATABASE_URL'] ?? '';
const U = '0'.repeat(25) + 'C';
const T = '0'.repeat(25) + 'D';
const R = '0'.repeat(25) + 'E';
const OTHER = '0'.repeat(25) + 'J';

async function insertDecision(c: pg.Client, id: string, outcome: string): Promise<void> {
  await c.query(
    `INSERT INTO policy.policy_decision
     (id, user_id, agent_id, task_id, action_hash, outcome, stage, reason, decided_at, request_id)
     VALUES ($1, $2, $2, $3, '\\x00', $4, 's', 'r', now(), $5)`,
    [id, U, T, outcome, R],
  );
}

describe('withUserContext (static)', () => {
  it('rejects non-ULID before connecting', async () => {
    const pool = { connect: () => Promise.reject(new Error('no connect')) } as unknown as pg.Pool;
    await expect(withUserContext(pool, 'nope', async () => 1)).rejects.toThrow(/ULID/);
    // 26 chars but over 128 bits: first char must be 0-7.
    await expect(withUserContext(pool, '8'.repeat(26), async () => 1)).rejects.toThrow(/ULID/);
  });
});

describe.skipIf(!url)('guard enforcement schema (integration)', () => {
  it('task_principal, allow uniqueness, ask-then-allow', async () => {
    await migrate(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
      await c.query('SET LOCAL ROLE runtime_owner');
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, definition_version,
           goal, hop, requested_by, routine_id)
         VALUES ($1, $2, $2, 'normal', 0, 3, 'summarise my inbox', 2, $4, $3)`,
        [T, U, R, `agent:${U}`],
      );
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', '', true)");
      await c.query('SET LOCAL ROLE policy_owner');
      const p = await c.query('SELECT * FROM policy.task_principal($1)', [T]);
      expect(p.rows).toEqual([
        {
          user_id: U,
          owner_agent_id: U,
          mode: 'normal',
          definition_version: 3,
          delegation_depth: 0,
          goal: 'summarise my inbox',
          hop: 2,
          requested_by: `agent:${U}`,
          routine_id: R,
        },
      ]);
      await c.query('RESET ROLE');
      // The login inherits runtime_owner; the lookup policy must not leak
      // another tenant's task to an ordinary session.
      await c.query("SELECT set_config('app.user_id', $1, true)", [OTHER]);
      const leak = await c.query('SELECT id FROM runtime.task WHERE id = $1', [T]);
      expect(leak.rows).toEqual([]);
      await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
      await c.query('SET LOCAL ROLE policy_owner');
      await insertDecision(c, '0'.repeat(25) + 'F', 'ask');
      await insertDecision(c, '0'.repeat(25) + 'G', 'allow');
      await c.query('SAVEPOINT s');
      await expect(insertDecision(c, '0'.repeat(25) + 'H', 'allow')).rejects.toMatchObject({
        code: '23505',
      });
      await c.query('ROLLBACK TO s');
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });

  it('task_principal (0044) keeps its owner, grants and a goal-less task', async () => {
    await migrate(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
      await c.query('SET LOCAL ROLE runtime_owner');
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
         VALUES ($1, $2, $2, 'normal', 0)`,
        [T, U],
      );
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', '', true)");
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
      await c.query('SET LOCAL ROLE policy_owner');
      const p = await c.query('SELECT * FROM policy.task_principal($1)', [T]);
      expect(p.rows[0]).toMatchObject({
        goal: null,
        hop: 0,
        requested_by: null,
        routine_id: null,
      });
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_owner');
      await expect(c.query('CREATE TABLE policy.rogue (x int)')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });

  it('registry_owner can read only its own user grants', async () => {
    await migrate(url);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    const ins = `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 't', 'allow', $2)`;
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
      await c.query(ins, [T, U]);
      await c.query("SELECT set_config('app.user_id', $1, true)", [OTHER]);
      await c.query(ins, [R, OTHER]);
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', $1, true)", [U]);
      await c.query('SET LOCAL ROLE registry_owner');
      const res = await c.query('SELECT agent_id FROM policy."grant"');
      const agents = res.rows.map((r: { agent_id: string }) => r.agent_id);
      expect(agents).toContain(T);
      expect(agents).not.toContain(R);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });

  it('withUserContext sets app.user_id and rolls back on throw', async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      const got = await withUserContext(pool, U, async (cl) => {
        const r = await cl.query("SELECT current_setting('app.user_id', true) AS v");
        return r.rows[0].v as string;
      });
      expect(got).toBe(U);
      await expect(
        withUserContext(pool, U, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
    } finally {
      await pool.end();
    }
  });
});
