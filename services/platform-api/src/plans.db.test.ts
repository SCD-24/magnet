/**
 * The Plan view reads (plans-store.ts) over real Postgres RLS, read as a test role that inherits
 * platform_api_plans and platform_api_reader, like the deployed service role: tenants never see
 * each other's plans, the list for a thread, the usage of a plan and its version.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock
 * first, as planTx (packages/db/src/__fixtures__/plan.ts) does: other test files re-apply the plan
 * migrations, whose DDL locks the plan tables. The store's own transactions become savepoints.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listPlans, loadPlan } from './plans-store.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_plans_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status)
  VALUES ($1, $2, $3, 'normal', 0, 'completed')`;
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal)
  VALUES ($1, $2, $3, $4, 'team/app', 'Fix the parser.', 'The parser accepts empty input.')`;
const PLAN_TASK_SQL = `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title,
    brief, complexity, done_when)
  VALUES ($1, $2, $3, 1, $4, 'A task', 'Change the parser.', 'low', 'The test passes.')`;
/** A pending check proposal of the repository `$2`, with a valid script hash and approval hash. */
const PROPOSAL_SQL = `INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash,
    check_id, tier, command, script_sha256, timeout_s, agent_id)
  SELECT $1, $2, runtime.repo_check_hash('fast', 'pnpm test', h.sha, NULL, NULL, 600), 'unit',
    'fast', 'pnpm test', h.sha, 600, $3
  FROM (SELECT encode(sha256(''::bytea), 'hex') AS sha) h`;
const LINK_SQL = `INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role)
  VALUES ($1, $2, $3, $4)`;
/** A link made after the ones of the same transaction (their created_at is the transaction's). */
const LATER_LINK_SQL = `INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role, created_at)
  VALUES ($1, $2, $3, $4, now() + interval '1 minute')`;
const SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'completed', $6)`;
const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, 'agent-worker', 'untrusted')`;

/** The store's transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT plans_store',
  COMMIT: 'RELEASE SAVEPOINT plans_store',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT plans_store',
};

/** A pool whose one client is the test transaction, switched to the test role. */
function txPool(c: pg.Client): pg.Pool {
  const client = {
    query: (sql: string, params?: unknown[]) => c.query(NESTED[sql] ?? sql, params),
    release: () => undefined,
  };
  const connect = async () => {
    await c.query('RESET ROLE');
    await c.query(`SET LOCAL ROLE ${TEST_ROLE}`);
    return client;
  };
  return { connect } as unknown as pg.Pool;
}

/** Runs `sql` as the plan store's owner under `user`. */
async function asOwner(c: pg.Client, user: string, sql: string, params: unknown[]): Promise<void> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
  await c.query(sql, params);
}

/** Seeds the rows of one tenant's agent. */
function seeder(c: pg.Client, user: string, agent: string) {
  const task = async (): Promise<string> => {
    const id = ulid();
    await asOwner(c, user, TASK_SQL, [id, agent, user]);
    return id;
  };
  const event = async (taskId: string, type: string, payload: object): Promise<void> => {
    await c.query('RESET ROLE');
    await c.query(EVENT_SQL, [ulid(), agent, taskId, type, payload, user]);
  };
  /** A plan led by a new task created in `thread`; returns the plan and the lead task. */
  const plan = async (thread: string, repoKey = `git.example.org/${ulid()}`) => {
    const id = ulid();
    const lead = await task();
    await asOwner(c, user, PLAN_SQL, [id, user, agent, repoKey]);
    await asOwner(c, user, PLAN_TASK_SQL, [id, 't1', user, 1]);
    await asOwner(c, user, LINK_SQL, [id, lead, user, 'lead']);
    await event(lead, 'task.created', { taskId: lead, threadId: thread });
    return { id, lead };
  };
  return { task, event, plan };
}

const calls = (inputTokens: number, outputTokens: number) => ({
  model: 'm',
  inputTokens,
  outputTokens,
  byModel: [{ model: 'm', calls: 1, inputTokens, outputTokens, cacheReadTokens: 1 }],
});

describe.skipIf(databaseUrl === undefined)('Plan view reads (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agent = ulid();
  let admin: pg.Pool;

  /** Runs `fn` in a transaction that takes the migration lock first and is always rolled back. */
  async function planTx(fn: (c: pg.Client, pool: pg.Pool) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await fn(c, txPool(c));
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
  });
  afterAll(async () => {
    // The pool is unset when beforeAll failed; teardown must not throw over that setup error.
    await (admin as pg.Pool | undefined)?.end();
  });

  it('never shows one tenant the plans of another', () =>
    planTx(async (c, pool) => {
      const mine = await seeder(c, userA, agent).plan(ulid());
      const theirs = await seeder(c, userB, agent).plan(ulid());
      expect((await listPlans(pool, userA, agent)).map((p) => p.id)).toEqual([mine.id]);
      expect((await listPlans(pool, userB, agent)).map((p) => p.id)).toEqual([theirs.id]);
      expect(await loadPlan(pool, userB, mine.id)).toBeUndefined();
      expect((await loadPlan(pool, userA, mine.id))?.plan.id).toBe(mine.id);
    }));

  it('answers checks as the need of the plans of a repository with a pending proposal', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const [repoKey, otherKey] = [`git.example.org/${ulid()}`, `git.example.org/${ulid()}`];
      const [waiting, quiet] = [
        await seed.plan(ulid(), repoKey),
        await seed.plan(ulid(), otherKey),
      ];
      await asOwner(c, userA, PROPOSAL_SQL, [userA, repoKey, agent]);
      await asOwner(c, userB, PROPOSAL_SQL, [userB, otherKey, agent]);
      const listed = await listPlans(pool, userA, agent, undefined, true);
      const pending = new Map(listed.map((p) => [p.id, p.checks_pending]));
      expect([pending.get(waiting.id), pending.get(quiet.id)]).toEqual([true, false]);
      const detail = await loadPlan(pool, userA, waiting.id, true);
      expect(detail?.plan.checks_pending).toBe(true);
      expect(detail?.check_setup?.pending.map((p) => p.check_id)).toEqual(['unit']);
      expect(detail?.check_setup?.pending[0]).toMatchObject({ replaces: false, previous: null });
      const off = await loadPlan(pool, userA, waiting.id);
      expect([off?.plan.checks_pending, off?.check_setup]).toEqual([false, undefined]);
      expect((await listPlans(pool, userA, agent)).every((p) => !p.checks_pending)).toBe(true);
    }));

  it('lists the plans of a thread with their thread ids', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const [here, there] = [ulid(), ulid()];
      const inThread = await seed.plan(here);
      const other = await seed.plan(there);
      const next = await seed.task();
      await asOwner(c, userA, LATER_LINK_SQL, [inThread.id, next, userA, 'continuation']);
      await seed.event(next, 'task.created', { taskId: next, threadId: there });
      const listed = await listPlans(pool, userA, agent, here);
      expect(listed.map((p) => [p.id, p.thread_ids])).toEqual([[inThread.id, [there, here]]]);
      const all = await listPlans(pool, userA, agent, there);
      expect(all.map((p) => p.id).sort()).toEqual([inThread.id, other.id].sort());
    }));

  it('counts the model calls of the lead and a sub-agent of the plan, no other task', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const { id, lead } = await seed.plan(ulid());
      const child = await seed.task();
      await asOwner(c, userA, SUB_AGENT_SQL, [ulid(), userA, agent, lead, child, id]);
      const stranger = await seed.task();
      await seed.event(lead, 'step.model_call', calls(10, 1));
      await seed.event(lead, 'step.model_call', calls(20, 2));
      await seed.event(child, 'step.model_call', calls(300, 3));
      await seed.event(stranger, 'step.model_call', calls(4000, 4));
      await seed.event(lead, 'agent.reply', calls(50000, 5));
      expect((await loadPlan(pool, userA, id))?.usage).toEqual({
        rounds: 3,
        input_tokens: 330,
        output_tokens: 6,
        cache_read_tokens: 3,
        cache_write_tokens: 0,
      });
    }));

  it('changes the version when a task is added', () =>
    planTx(async (c, pool) => {
      const { id } = await seeder(c, userA, agent).plan(ulid());
      const before = (await loadPlan(pool, userA, id))?.plan.version;
      expect(before).toMatch(/^[0-9a-f]{32}$/);
      expect((await loadPlan(pool, userA, id))?.plan.version).toBe(before);
      await asOwner(c, userA, PLAN_TASK_SQL, [id, 't2', userA, 2]);
      expect((await loadPlan(pool, userA, id))?.plan.version).not.toBe(before);
    }));
});
