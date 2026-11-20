import { withUserContext } from '@magnet/db';
import type { SpawnToolInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import type { Parent } from './sub-agent-types.js';
import { waveRefusal, waveWidth } from './sub-agent-wave.js';

const DATABASE_URL = process.env['DATABASE_URL'];
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const LOCK_NOT_AVAILABLE = '55P03';
const WAVE_FULL =
  'plan_task: the wave is full: as many sub-agents of this plan are running as may run at once; spawn this task again when one of them has ended';
const SAME = 'plan_task: a sub-agent is already building this task';
const clashWith = (task: string) =>
  `plan_task: task ${task} is still being built and names some of the same files; wait for it or change the plan`;
const LEAD: Parent = {
  task: {
    hop: 0,
    correlationId: null,
    threadId: undefined,
    delegationDepth: 0,
    parentInRoom: false,
  },
  sub: undefined,
};
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status)
  VALUES ($1, $2, $3, $4, 'repo', 'do it', 'done', 'open')`;
const PLAN_TASK_SQL = `INSERT INTO runtime.plan_task
    (plan_id, id, user_id, wave, position, title, brief, done_when, files)
  VALUES ($1, $2, $3, 1, $4, 't', 'b', 'w', $5)`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status)
  VALUES ($1, $2, $3, 'normal', 0, 'running')`;
const SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, parent_sub_agent_id, depth, name, brief, tools_ceiling, status,
    plan_id, plan_task_id, review_id)
  VALUES ($1, $2, $3, $4, $4, $5, $6, 1, 'n', 'b', '[]', 'running', $7, $8, $9)`;

interface Tenant {
  user: string;
  agent: string;
  plan: string;
}

describe.skipIf(DATABASE_URL === undefined)('wave refusal against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const a: Tenant = { user: ulid(), agent: ulid(), plan: ulid() };
  const otherPlan = ulid();
  const b: Tenant = { user: ulid(), agent: ulid(), plan: ulid() };
  // Task ids of plan `a.plan` and the files each names.
  const FILES: Record<string, string[]> = {
    'n1-a': ['src/a/'],
    'n2-b': ['src/b.ts'],
    'n3-c': ['src/a/x.ts'],
    'n4-d': ['docs/'],
    'n5-e': ['lib/'],
  };

  const call = (plan: string, task: string): SpawnToolInput => ({
    ...{ name: 'n', brief: 'b', tools: [], skills: [] },
    plan_task: { plan, task },
  });

  async function asOwner(c: pg.PoolClient, user: string, sql: string, params: unknown[]) {
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query('SET LOCAL ROLE runtime_owner');
    return c.query(sql, params);
  }

  async function asService(c: pg.PoolClient, user: string) {
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query('SET LOCAL ROLE runtime_service');
  }

  /** A running sub-agent row (a task row unless `review` or `parent` says otherwise). */
  async function running(
    c: pg.PoolClient,
    t: Tenant,
    row: { plan?: string; task?: string | null; review?: string; parent?: string },
  ): Promise<string> {
    const [id, parentTask, childTask] = [ulid(), ulid(), ulid()];
    await asOwner(c, t.user, TASK_SQL, [parentTask, t.agent, t.user]);
    await asOwner(c, t.user, TASK_SQL, [childTask, t.agent, t.user]);
    const values = [id, t.user, t.agent, parentTask, childTask, row.parent ?? null];
    const plan = row.plan ?? t.plan;
    const task = row.task === undefined ? null : row.task;
    await asOwner(c, t.user, SUB_AGENT_SQL, [...values, plan, task, row.review ?? null]);
    return id;
  }

  const end = (c: pg.PoolClient, t: Tenant, id: string) =>
    asOwner(c, t.user, "UPDATE runtime.sub_agent SET status = 'completed' WHERE id = $1", [id]);

  async function seed(c: pg.PoolClient, t: Tenant, plan: string, files: Record<string, string[]>) {
    await asOwner(c, t.user, PLAN_SQL, [plan, t.user, t.agent, `repo-${plan}`]);
    let position = 1;
    for (const [id, f] of Object.entries(files)) {
      await asOwner(c, t.user, PLAN_TASK_SQL, [plan, id, t.user, position++, JSON.stringify(f)]);
    }
  }

  /** A transaction that takes the migration lock first and is always rolled back. */
  async function tx(fn: (c: pg.PoolClient) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await seed(c, a, a.plan, FILES);
      await seed(c, a, otherPlan, { 'n1-a': ['src/a/'] });
      await seed(c, b, b.plan, { 'n1-a': ['src/a/'], 'n2-b': ['src/b.ts'] });
      await fn(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  const refusal = async (c: pg.PoolClient, task: string, width: number, t: Tenant = a) => {
    await asService(c, t.user);
    return waveRefusal(c, call(t.plan, task), width, LEAD);
  };

  afterAll(() => admin.end());

  it('refuses the third plan-task sub-agent at width 2 and allows it after one ended', () =>
    tx(async (c) => {
      const first = await running(c, a, { task: 'n2-b' });
      await running(c, a, { task: 'n4-d' });
      expect(await refusal(c, 'n5-e', 2)).toBe(WAVE_FULL);
      expect(await refusal(c, 'n5-e', 3)).toBeUndefined();
      await end(c, a, first);
      expect(await refusal(c, 'n5-e', 2)).toBeUndefined();
    }));

  it('does not count a reviewer row or a sub-agent of another plan', () =>
    tx(async (c) => {
      await running(c, a, { task: 'n2-b' });
      await running(c, a, { task: null, review: ulid() });
      await running(c, a, { plan: otherPlan, task: 'n1-a' });
      expect(await refusal(c, 'n5-e', 2)).toBeUndefined();
      expect(await refusal(c, 'n5-e', 1)).toBe(WAVE_FULL);
    }));

  it('does not count a helper row of a running task', () =>
    tx(async (c) => {
      const parent = await running(c, a, { task: 'n2-b' });
      await running(c, a, { task: 'n2-b', parent });
      expect(await refusal(c, 'n5-e', 2)).toBeUndefined();
    }));

  it('refuses a clash with the task of a running sub-agent until it ended', () =>
    tx(async (c) => {
      const builder = await running(c, a, { task: 'n1-a' });
      expect(await refusal(c, 'n3-c', 16)).toBe(clashWith('n1-a'));
      expect(await refusal(c, 'n4-d', 16)).toBeUndefined();
      await end(c, a, builder);
      expect(await refusal(c, 'n3-c', 16)).toBeUndefined();
    }));

  it('refuses a second sub-agent for the same task', () =>
    tx(async (c) => {
      await running(c, a, { task: 'n2-b' });
      expect(await refusal(c, 'n2-b', 16)).toBe(SAME);
    }));

  it('lets a helper spawn of its parent task through', () =>
    tx(async (c) => {
      const parent = await running(c, a, { task: 'n2-b' });
      await asService(c, a.user);
      const sub = { id: parent, planId: a.plan, planTaskId: 'n2-b' } as unknown as Parent['sub'];
      expect(await waveRefusal(c, call(a.plan, 'n2-b'), 1, { ...LEAD, sub })).toBeUndefined();
    }));

  it('never counts another tenant rows', () =>
    tx(async (c) => {
      await running(c, b, { task: 'n1-a' });
      await running(c, b, { task: 'n2-b' });
      expect(await refusal(c, 'n2-b', 1)).toBeUndefined();
      expect(await refusal(c, 'n2-b', 1, b)).toBe(WAVE_FULL);
    }));

  it('takes the limit lock plan_limit takes: a held lock blocks a plan-task spawn only', async () => {
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      const key = `'plans:' || '${a.user}' || ':' || '${a.agent}'`;
      await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      await tx(async (c) => {
        await asService(c, a.user);
        await c.query("SET LOCAL lock_timeout = '200ms'");
        await expect(waveRefusal(c, call(a.plan, 'n5-e'), 2, LEAD)).rejects.toMatchObject({
          code: LOCK_NOT_AVAILABLE,
        });
      });
      await tx(async (c) => {
        await asService(c, a.user);
        await c.query("SET LOCAL lock_timeout = '200ms'");
        const plain = { name: 'n', brief: 'b', tools: [], skills: [] };
        expect(await waveRefusal(c, plain, 2, LEAD)).toBeUndefined();
      });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});

describe.skipIf(DATABASE_URL === undefined)('wave width setting against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const service = new pg.Pool({ connectionString: DATABASE_URL });
  service.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [user, agent] = [ulid(), ulid()];
  const locked = <T>(role: string | undefined, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      if (role !== undefined) await c.query(`SET LOCAL ROLE ${role}`);
      return fn(c);
    });

  afterAll(async () => {
    await locked('runtime_owner', (c) =>
      c.query('DELETE FROM runtime.dev_setting WHERE user_id = $1', [user]),
    );
    await locked(undefined, async (c) => {
      await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
    });
    await service.end();
    await admin.end();
  });

  it('takes the stored wave_width of the agent, and the deployment width without one', async () => {
    await locked(undefined, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `m-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });
    const deps = {
      pool: service,
      limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50, waveWidth: 2 },
    };
    expect(await waveWidth(deps, { userId: user, agentId: agent })).toBe(2);
    await locked('platform_api_plans', (c) =>
      c.query(
        `SELECT runtime.dev_setting_put('agent', $1, '{"wave_width": 5}'::jsonb, '[]'::jsonb)`,
        [agent],
      ),
    );
    expect(await waveWidth(deps, { userId: user, agentId: agent })).toBe(5);
  }, 30_000);
});
