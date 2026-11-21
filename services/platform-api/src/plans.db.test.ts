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
import type { PlanPrView } from '@magnet/api-contract/plan-view';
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
const GATE_SQL = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
  VALUES ($1, $2, $3, $4, '[]')`;
const SETTING_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, 'agent', $2, 'require_gate', 'true')
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`;
/** A block notice of `$3` for the repository `$4` (NULL: any), made `$5` days ago. */
const NOTICE_SQL = `INSERT INTO policy.pr_block_notice (id, user_id, agent_id, role, reason, repo_key, at)
  VALUES ($1, $2, $3, 'open_pr', $6, $4, now() - make_interval(days => $5::int))`;
const LINK_SQL = `INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role)
  VALUES ($1, $2, $3, $4)`;
/** A link made after the ones of the same transaction (their created_at is the transaction's). */
const LATER_LINK_SQL = `INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role, created_at)
  VALUES ($1, $2, $3, $4, now() + interval '1 minute')`;
const SUB_AGENT_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'completed', $6)`;
const PR_COLUMNS_SQL = `UPDATE runtime.plan SET pr_url = 'https://git.example.org/team/app/pull/7',
    pr_number = 7, pr_state = 'open', ci_state = 'failed', pr_head_sha = $2,
    pr_summary = 'Lint failed.', pr_checked_at = '2026-05-01T10:00:00Z' WHERE id = $1`;
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const REGISTRY_AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status)
  VALUES ($1, $2, 'active')`;
/** A follow-up routine of plan `$4`, switched off, ending at a fixed time. */
const ROUTINE_SQL = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt,
    enabled, plan_id, ends_at)
  VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', 'p', false, $4, '2026-05-08T10:00:00Z')`;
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

/** Runs `sql` as the owner of the policy tables under `user`. */
async function asPolicyOwner(c: pg.Client, user: string, sql: string, params: unknown[]) {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query('SET LOCAL ROLE policy_owner');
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
  const status = (id: string, to: string) =>
    asOwner(c, user, 'UPDATE runtime.plan SET status = $2 WHERE id = $1', [id, to]);
  const gate = (id: string, state: string) =>
    asOwner(c, user, GATE_SQL, [id, user, 'a'.repeat(40), state]);
  const notice = (reason: string, repoKey: string | null, daysAgo = 0, owner = user) =>
    asPolicyOwner(c, owner, NOTICE_SQL, [ulid(), owner, agent, repoKey, daysAgo, reason]);
  const requireGate = () => asOwner(c, user, SETTING_SQL, [user, agent]);
  return { task, event, plan, status, gate, notice, requireGate };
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

  it('reads the gate, the switches and the newest held step of the caller only', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const repoKey = `git.example.org/${ulid()}`;
      const { id } = await seed.plan(ulid(), repoKey);
      await seed.status(id, 'ready_to_ship');
      await seed.gate(id, 'passed');
      await seed.requireGate();
      await seed.notice('too old', repoKey, 8);
      await seed.notice('other repo', 'git.example.org/other', 0);
      await seed.notice('other tenant', repoKey, 0, userB);
      await seed.notice('any repo', null, 2);
      await seed.notice('this repo', repoKey, 1);
      const shown = (await loadPlan(pool, userA, id, true))?.gates;
      expect(shown?.gate).toMatchObject({ state: 'passed', required: true, remote_base_sha: null });
      expect(shown?.dev_gate).toEqual({ require_gate: true, force_with_lease: false });
      expect(shown?.pr_blocked).toMatchObject({ role: 'open_pr', reason: 'this repo' });
      expect((await loadPlan(pool, userA, id))?.gates).toBeUndefined();
      expect((await loadPlan(pool, userB, id, true))?.gates).toBeUndefined();
    }));

  it('shows a stored pass as stale until the plan is ready to ship, and no notice before', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const { id } = await seed.plan(ulid());
      await seed.gate(id, 'passed');
      await seed.notice('held', null);
      const gates = async () => (await loadPlan(pool, userA, id, true))?.gates;
      expect(await gates()).toMatchObject({ gate: { state: 'stale' }, pr_blocked: null });
      await seed.status(id, 'ready_to_ship');
      expect(await gates()).toMatchObject({
        gate: { state: 'passed' },
        pr_blocked: { reason: 'held' },
      });
    }));

  it('answers the gate needs of the list and of the detail alike', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const [waiting, held, quiet] = [
        await seed.plan(ulid()),
        await seed.plan(ulid()),
        await seed.plan(ulid()),
      ];
      await seed.gate(waiting.id, 'needs_ack');
      await seed.status(held.id, 'ready_to_ship');
      await seed.notice('held', null);
      const listed = await listPlans(pool, userA, agent, undefined, true);
      const byId = new Map(listed.map((p) => [p.id, [p.gate_waiting, p.pr_held]]));
      expect([waiting, held, quiet].map((p) => byId.get(p.id))).toEqual([
        [true, false],
        [false, true],
        [false, false],
      ]);
      for (const p of [waiting, held, quiet]) {
        const row = (await loadPlan(pool, userA, p.id, true))?.plan;
        expect([row?.gate_waiting, row?.pr_held]).toEqual(byId.get(p.id));
      }
      const off = await listPlans(pool, userA, agent);
      expect(off.every((p) => !p.gate_waiting && !p.pr_held)).toBe(true);
    }));

  it('gives no gate_ack need to a shipped or abandoned plan whose gate waits', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const [open, shipped, abandoned] = [
        await seed.plan(ulid()),
        await seed.plan(ulid()),
        await seed.plan(ulid()),
      ];
      for (const p of [open, shipped, abandoned]) await seed.gate(p.id, 'needs_ack');
      await seed.status(shipped.id, 'shipped');
      await seed.status(abandoned.id, 'abandoned');
      const listed = new Map(
        (await listPlans(pool, userA, agent, undefined, true)).map((p) => [p.id, p.gate_waiting]),
      );
      expect([open, shipped, abandoned].map((p) => listed.get(p.id))).toEqual([true, false, false]);
      for (const p of [open, shipped, abandoned]) {
        const row = (await loadPlan(pool, userA, p.id, true))?.plan;
        expect(row?.gate_waiting).toBe(listed.get(p.id));
      }
    }));

  it('reads the pull request of a plan with its routine as stored, and null without a URL', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, agent);
      const [bare, open, followed] = [
        await seed.plan(ulid()),
        await seed.plan(ulid()),
        await seed.plan(ulid()),
      ];
      const sha = 'a'.repeat(40);
      for (const p of [open, followed]) await asOwner(c, userA, PR_COLUMNS_SQL, [p.id, sha]);
      await c.query('RESET ROLE');
      await c.query("SELECT set_config('app.user_id', $1, true)", [userA]);
      await c.query(USER_SQL, [userA, `u-${userA}`]);
      await c.query(REGISTRY_AGENT_SQL, [agent, userA]);
      await c.query('SET LOCAL ROLE scheduling_owner');
      await c.query(ROUTINE_SQL, [ulid(), userA, agent, followed.id]);
      const pr = async (id: string, user = userA) =>
        (await loadPlan(pool, user, id))?.plan as { pr?: PlanPrView | null } | undefined;
      expect((await pr(bare.id))?.pr).toBeNull();
      expect((await pr(open.id))?.pr).toEqual({
        state: 'open',
        ci_state: 'failed',
        head_sha: sha,
        summary: 'Lint failed.',
        checked_at: '2026-05-01T10:00:00.000Z',
        follow_up: null,
      });
      expect((await pr(followed.id))?.pr?.follow_up).toEqual({
        enabled: false,
        ends_at: '2026-05-08T10:00:00.000Z',
      });
      expect(await pr(followed.id, userB)).toBeUndefined();
    }));
});
