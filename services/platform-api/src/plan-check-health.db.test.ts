/**
 * The health of a plan's checks (plan-check-health.ts) over real Postgres RLS, read as a test role
 * that inherits platform_api_plans like the deployed service role. Runs are seeded the way the
 * system writes them: a running verify run finished through runtime.plan_verify_finish as the
 * runtime role, so results, attempts and tests are what that function stores.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock first,
 * as planTx (packages/db/src/__fixtures__/plan.ts, not exported to this service) does: other test
 * files re-apply the plan migrations, whose DDL locks the plan tables.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCheckHealth } from './plan-check-health.js';
import { loadPlanChecks } from './plan-checks-store.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const RUNTIME_ROLE = 'runtime_service';
const TEST_ROLE = 'platform_api_plan_health_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal)
  VALUES ($1, $2, $3, $4, 'team/app', 'Fix the parser.', 'The parser accepts empty input.')`;
const CHECK_SQL = `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256,
    approval_hash, timeout_s)
  SELECT $1, $2, $3, 'fast', $4, h.sha, runtime.repo_check_hash('fast', $4, h.sha, NULL, NULL, 600),
    600
  FROM (SELECT encode(sha256(''::bytea), 'hex') AS sha) h`;
const SETUP_SQL = `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256,
    approval_hash, timeout_s)
  SELECT $1, $2, 'prep', 'setup', $3, h.sha, runtime.repo_check_hash('setup', $3, h.sha, NULL, NULL, 900),
    900
  FROM (SELECT encode(sha256(''::bytea), 'hex') AS sha) h`;
const RUN_SQL = `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, scope, state,
    commit_sha, created_at, started_at, task_ids)
  VALUES ($1, $2, $3, $4, 'verify', 'plan', 'running', $5, $6, $6, '[]')`;
const FINISH_SQL = 'SELECT runtime.plan_verify_finish($1, $2::jsonb, $3::jsonb)';
const FULL = 'pnpm test';
const AFFECTED = 'vitest related src/a.ts';
const FIRST_RUN_AT = Date.parse('2026-01-01T00:00:00Z');
const SECOND_MS = 1000;
const sha = (c: string) => c.repeat(40);

type Row = Record<string, unknown>;
interface Who {
  user: string;
  agent: string;
  repo: string;
  plan: string;
}
/** One run to seed: its commit and the results of its checks. */
interface Spec {
  commit?: string;
  results: Row[];
}

/** One attempt of the fast check `unit`: it passed in 10 s running the full command by default. */
const result = (extra: Row = {}): Row => ({
  ...{ check_id: 'unit', attempt: 1, tier: 'fast', command: FULL, exit_code: 0 },
  ...{ duration_ms: 10000, timed_out: false, ran: true, script_changed: false, tests: [] },
  ...extra,
});
const test = (name: string, outcome: string, duration_ms = 5) => ({ name, outcome, duration_ms });
/** A run of one passing `unit` result. */
const pass = (ms: number, extra: Row = {}): Spec => ({
  commit: sha('a'),
  results: [result({ duration_ms: ms, ...extra })],
});

describe.skipIf(databaseUrl === undefined)('Plan check health (requires DATABASE_URL)', () => {
  let admin: pg.Pool;

  /** Runs `fn` in a transaction that takes the migration lock first and is always rolled back. */
  async function planTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await fn(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  /** Switches the transaction to `role` under `user`. */
  async function as(c: pg.Client, role: string, user: string): Promise<void> {
    await c.query('RESET ROLE');
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query(`SET LOCAL ROLE ${role}`);
  }

  /** A user's plan and approved `unit` check in a repository of its own. */
  async function who(
    c: pg.Client,
    user = ulid(),
    repo = `git.example.org/${ulid()}`,
  ): Promise<Who> {
    const w = { user, agent: ulid(), repo, plan: ulid() };
    await as(c, OWNER_ROLE, user);
    await c.query(PLAN_SQL, [w.plan, user, w.agent, w.repo]);
    await c.query(CHECK_SQL, [user, w.repo, 'unit', FULL]);
    return w;
  }

  /** Files each spec as a running verify run, oldest first, and finishes it as the runtime. */
  async function seed(c: pg.Client, w: Who, specs: Spec[]): Promise<void> {
    for (const [i, spec] of specs.entries()) {
      const run = ulid();
      const at = new Date(FIRST_RUN_AT + i * SECOND_MS).toISOString();
      await as(c, OWNER_ROLE, w.user);
      await c.query(RUN_SQL, [run, w.user, w.agent, w.plan, spec.commit ?? sha('a'), at]);
      await as(c, RUNTIME_ROLE, w.user);
      await c.query(FINISH_SQL, [run, JSON.stringify(spec.results), '{"unmerged_task_ids":[]}']);
    }
  }

  /** The health of the plan as the user reads it. */
  async function health(c: pg.Client, w: Who) {
    await as(c, TEST_ROLE, w.user);
    return loadCheckHealth(c, { id: w.plan, repo_key: w.repo });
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

  it('answers the median duration and the run count per test, slowest median first', () =>
    planTx(async (c) => {
      const w = await who(c);
      const run = (a: number, b: number): Spec => ({
        results: [result({ tests: [test('slow', 'passed', a), test('quick', 'passed', b)] })],
      });
      await seed(c, w, [run(100, 1), run(300, 2), run(200, 3), run(400, 4)]);
      expect(await health(c, w)).toMatchObject({
        state: 'ok',
        slowest_tests: [
          { check_id: 'unit', name: 'slow', median_ms: 250, runs: 4 },
          { check_id: 'unit', name: 'quick', median_ms: 3, runs: 4 },
        ],
      });
    }));

  it('counts a test failed in one run and passed in another run of the same commit as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const flip = (outcome: string): Row[] => [
        result({ tests: [test('flip', outcome), test('steady', 'passed')] }),
      ];
      await seed(c, w, [
        { commit: sha('b'), results: flip('failed') },
        { commit: sha('b'), results: flip('passed') },
        { commit: sha('b'), results: flip('failed') },
      ]);
      const h = await health(c, w);
      expect(h).toMatchObject({
        flaky_tests: [{ check_id: 'unit', name: 'flip', flaky_runs: 2, runs: 3 }],
      });
    }));

  it('does not count a test failed on one commit and passed on another as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const only = (outcome: string): Row[] => [result({ tests: [test('moved', outcome)] })];
      await seed(c, w, [
        { commit: sha('b'), results: only('failed') },
        { commit: sha('c'), results: only('passed') },
      ]);
      expect(await health(c, w)).toMatchObject({ state: 'ok', flaky_tests: [] });
    }));

  it('does not count two same-named tests of one run, one failed and one passed, as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const both = [result({ tests: [test('works', 'failed'), test('works', 'passed')] })];
      await seed(c, w, [{ commit: sha('b'), results: both }]);
      expect(await health(c, w)).toMatchObject({ state: 'ok', flaky_tests: [] });
    }));

  it('counts a test failed in run A and passed in run B of one commit as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const only = (outcome: string): Row[] => [result({ tests: [test('flip', outcome)] })];
      await seed(c, w, [
        { commit: sha('b'), results: only('failed') },
        { commit: sha('b'), results: only('passed') },
      ]);
      expect(await health(c, w)).toMatchObject({
        flaky_tests: [{ check_id: 'unit', name: 'flip', flaky_runs: 1, runs: 2 }],
      });
    }));

  it('does not count a test that only failed, in one run or in several, as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const twice = [result({ tests: [test('red', 'failed'), test('red', 'failed')] })];
      const once = [result({ tests: [test('red', 'failed')] })];
      await seed(c, w, [
        { commit: sha('b'), results: twice },
        { commit: sha('b'), results: once },
      ]);
      expect(await health(c, w)).toMatchObject({ state: 'ok', flaky_tests: [] });
    }));

  it('counts a check whose second attempt passed after a failed first as flaky', () =>
    planTx(async (c) => {
      const w = await who(c);
      const retried = [result({ exit_code: 1 }), result({ attempt: 2 })];
      await seed(c, w, [pass(10000), { results: retried }]);
      expect(await health(c, w)).toMatchObject({
        flaky_checks: [{ check_id: 'unit', flaky_runs: 1, runs: 2 }],
      });
    }));

  it('lists a check whose last run was over the budget of the runs before it', () =>
    planTx(async (c) => {
      const w = await who(c);
      await seed(c, w, [pass(10000), pass(10000), pass(10000), pass(40000)]);
      expect(await health(c, w)).toMatchObject({
        over_budget: [{ check_id: 'unit', last_ms: 40000, median_ms: 10000, budget_ms: 15000 }],
      });
    }));

  it('leaves the setup check out of the over-budget list while a fast check alike is listed', () =>
    planTx(async (c) => {
      const w = await who(c);
      await as(c, OWNER_ROLE, w.user);
      await c.query(SETUP_SQL, [w.user, w.repo, 'pnpm install']);
      const run = (ms: number): Spec => ({
        commit: sha('a'),
        results: [
          result({ check_id: 'prep', tier: 'setup', command: 'pnpm install', duration_ms: ms }),
          result({ duration_ms: ms }),
        ],
      });
      await seed(c, w, [run(10000), run(10000), run(10000), run(40000)]);
      expect(await health(c, w)).toMatchObject({ over_budget: [{ check_id: 'unit' }] });
    }));

  it('never takes an affected run as the last run of a check', () =>
    planTx(async (c) => {
      const w = await who(c);
      const affected = pass(99000, { command: AFFECTED });
      await seed(c, w, [pass(10000), pass(10000), pass(10000), affected]);
      expect(await health(c, w)).toMatchObject({ over_budget: [] });
    }));

  it('never takes a retry, a failed or a timed-out result as the last run of a check', () =>
    planTx(async (c) => {
      const w = await who(c);
      const slow = { duration_ms: 99000 };
      await seed(c, w, [
        pass(10000),
        pass(10000),
        pass(10000),
        { results: [result({ exit_code: 1 }), result({ attempt: 2, ...slow })] },
        { results: [result({ exit_code: 1, ...slow })] },
        { results: [result({ timed_out: true, ...slow })] },
      ]);
      expect(await health(c, w)).toMatchObject({ over_budget: [] });
    }));

  it('leaves affected runs out of the median', () =>
    planTx(async (c) => {
      const w = await who(c);
      const quick = (): Spec => pass(1, { command: AFFECTED });
      await seed(c, w, [pass(10000), quick(), quick(), pass(10000), pass(30000)]);
      expect(await health(c, w)).toMatchObject({ over_budget: [] });
    }));

  it('reads nothing of another user or of another repository', () =>
    planTx(async (c) => {
      const mine = await who(c);
      const flaky = [result({ exit_code: 1 }), result({ attempt: 2 })];
      const noisy: Spec[] = [
        pass(10000),
        pass(10000),
        pass(10000),
        pass(80000),
        { results: flaky },
      ];
      await seed(c, await who(c, ulid(), mine.repo), noisy);
      await seed(c, await who(c, mine.user), noisy);
      await seed(c, mine, [pass(10000)]);
      expect(await health(c, mine)).toEqual({
        ...{ state: 'ok', flaky_tests: [], flaky_checks: [], over_budget: [] },
        slowest_tests: [],
      });
    }));

  it('answers empty lists for a repository without runs', () =>
    planTx(async (c) => {
      const w = await who(c);
      expect(await health(c, w)).toEqual({
        ...{ state: 'ok', slowest_tests: [], flaky_tests: [] },
        ...{ flaky_checks: [], over_budget: [] },
      });
    }));

  it('answers unavailable from a failing health query and leaves the transaction usable', () =>
    planTx(async (c) => {
      const w = await who(c);
      await seed(c, w, [pass(10000)]);
      await as(c, TEST_ROLE, w.user);
      const failing = {
        query: (sql: string, params?: unknown[]) =>
          sql.includes('percentile_cont') ? c.query('SELECT 1 / 0') : c.query(sql, params),
      } as unknown as pg.ClientBase;
      const view = await loadPlanChecks(failing, { id: w.plan, repo_key: w.repo });
      expect(view.health).toEqual({ state: 'unavailable' });
      expect((await c.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
      expect((await loadPlanChecks(c, { id: w.plan, repo_key: w.repo })).health?.state).toBe('ok');
    }));
});
