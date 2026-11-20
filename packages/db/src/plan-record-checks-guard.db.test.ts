import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl, fixture, inTx, lockMigrationDdl, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  type PlanSummary,
  planTx,
  readPlanTasks,
  seedTask,
} from './__fixtures__/plan.js';
import {
  checkHash,
  REPO_KEY,
  seedCheck,
  seedProposal,
  seedRepoSetting,
  sha256,
} from './__fixtures__/repo-checks.js';

/**
 * 0197: runtime.plan_record_checks refuses the lead's own results with 'plan_checks_approved'
 * while the repository has an approved check and is not set to no checks, and it takes the
 * repository's advisory lock before the plan row, as the user's check actions (0196) do.
 */
const U = fixture('GA');
/** Tenant of the committed rows of the lock tests; removed after the run. */
const CU = randomUlid();
const AGENT = fixture('GB');
const SHA = 'b'.repeat(40);
const PASS = { command: 'pnpm test', exit_code: 0 };
const API_ROLE = 'platform_api_plans';
const DECIDE_SQL = 'SELECT runtime.repo_check_decide($1, $2::text[], NULL) AS r';
const SCRIPT = 'run unit';

type Row = Record<string, unknown>;
interface Lead {
  planId: string;
  task: string;
}

/** A plan of `user` whose wave-1 task t1 is started, and the lead's task. */
async function startedPlan(c: pg.Client, user: string, agent: string): Promise<Lead> {
  const task = await seedTask(c, user, agent);
  const { plan } = await callPlan<{ plan: PlanSummary }>(c, user, 'create', task, createArgs());
  await callPlan(c, user, 'task_set', task, { plan: plan.id, op: 'start', ids: ['t1'] });
  return { planId: plan.id, task };
}

/** The p_args of a passing self-run verify of the whole plan. */
const verifyArgs = (lead: Lead): PlanArgs => ({
  plan: lead.planId,
  scope: 'plan',
  commit: SHA,
  checks: [PASS],
});

/** The plan_check rows of a plan, as the owner. */
function checkRows(c: pg.Client, user: string, planId: string): Promise<Row[]> {
  return asOwner(c, user, 'SELECT * FROM runtime.plan_check WHERE plan_id = $1', [planId]);
}

/** Runs `fn` in a transaction of `c` that is committed. */
async function committed<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try {
    const out = await fn();
    await c.query('COMMIT');
    return out;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

/**
 * Runs `fn` with two open connections, as plan-concurrency.db.test.ts: `a` alone holds the
 * migration lock for its session, before either touches a table; anything left open is rolled back.
 */
async function withPair(fn: (a: pg.Client, b: pg.Client) => Promise<void>): Promise<void> {
  const a = new pg.Client({ connectionString: dbUrl });
  const b = new pg.Client({ connectionString: dbUrl });
  await Promise.all([a.connect(), b.connect()]);
  try {
    await a.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await fn(a, b);
  } finally {
    await Promise.all([a.query('ROLLBACK'), b.query('ROLLBACK')]);
    await Promise.all([a.end(), b.end()]);
  }
}

/** Sends `sql` in the open transaction of `c` without waiting: it is expected to wait for a lock. */
function send<T>(c: pg.Client, sql: string, params: unknown[]): () => Promise<T> {
  const settled = Promise.allSettled([c.query<{ r: T }>(sql, params)]);
  return async () => {
    const [res] = await settled;
    if (res.status === 'rejected') throw res.reason;
    return res.value.rows[0]!.r;
  };
}

/** Whether `c` can take the repository's advisory lock now (taken for its transaction if so). */
async function repoLockFree(c: pg.Client): Promise<boolean> {
  const sql = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS free';
  const rows = await c.query<{ free: boolean }>(sql, [`repo_checks:${CU}:${REPO_KEY}`]);
  return rows.rows[0]!.free;
}

/** Committed: a started plan of CU and a pending proposal of the check `unit`; its hash. */
async function seedCommitted(a: pg.Client): Promise<Lead & { hash: string }> {
  return committed(a, async () => {
    const agent = randomUlid();
    const lead = await startedPlan(a, CU, agent);
    const x = { tier: 'fast', command: 'pnpm test', timeout: 600 };
    const hash = await checkHash(a, { ...x, sha: sha256(SCRIPT) });
    await seedProposal(a, CU, agent, {
      script_text: SCRIPT,
      script_sha256: sha256(SCRIPT),
      approval_hash: hash,
    });
    return { ...lead, hash };
  });
}

describe.skipIf(!dbUrl)('plan_record_checks: approved checks guard (0197, integration)', () => {
  it('refuses a self-run with plan_checks_approved while an approved check exists', async () => {
    await planTx(async (c) => {
      const lead = await startedPlan(c, U, AGENT);
      // Any tier, switched on or off, counts.
      await seedCheck(c, U, { id: 'e2e', tier: 'slow', enabled: false });
      const call = { fn: 'record_checks' as const, taskId: lead.task, args: verifyArgs(lead) };
      await expectRefused(c, U, call, 'plan_checks_approved');
      expect(await checkRows(c, U, lead.planId)).toEqual([]);
      const tasks = await readPlanTasks(c, U, lead.planId);
      expect(tasks.find((t) => t['id'] === 't1')).toMatchObject({ status: 'started' });
    });
  });

  it('records a self-run when the repository has no approved check', async () => {
    await planTx(async (c) => {
      const lead = await startedPlan(c, U, AGENT);
      // A check of another repository does not count.
      await seedCheck(c, U, { repo_key: 'git.example.org/team/other' });
      const out = await callPlan(c, U, 'record_checks', lead.task, verifyArgs(lead));
      expect(out).toMatchObject({ passed: true, done: ['t1'] });
      expect(await checkRows(c, U, lead.planId)).toEqual([
        expect.objectContaining({ source: 'self', command: 'pnpm test', exit_code: 0 }),
      ]);
    });
  });

  it('records a self-run when the user set the repository to no checks', async () => {
    await planTx(async (c) => {
      const lead = await startedPlan(c, U, AGENT);
      await seedCheck(c, U);
      await seedRepoSetting(c, U, true);
      const out = await callPlan(c, U, 'record_checks', lead.task, verifyArgs(lead));
      expect(out).toMatchObject({ passed: true, done: ['t1'] });
      expect(await checkRows(c, U, lead.planId)).toHaveLength(1);
      // Switched back to having checks, the approved check refuses the next self-run.
      await asOwner(c, U, 'UPDATE runtime.repo_setting SET no_checks = false WHERE user_id = $1', [
        U,
      ]);
      const call = { fn: 'record_checks' as const, taskId: lead.task, args: verifyArgs(lead) };
      await expectRefused(c, U, call, 'plan_checks_approved');
    });
  });
});

describe.skipIf(!dbUrl)(
  'plan_record_checks: approve and self-run in turn (0197, integration)',
  () => {
    beforeAll(async () => {
      // Applies the migrations once, as every other DB-gated file does.
      await inTx(() => Promise.resolve());
    });

    afterAll(async () => {
      const c = new pg.Client({ connectionString: dbUrl });
      await c.connect();
      try {
        await committed(c, async () => {
          await lockMigrationDdl(c);
          for (const table of ['plan', 'task', 'repo_check', 'repo_check_proposal']) {
            await asOwner(c, CU, `DELETE FROM runtime.${table} WHERE user_id = $1`, [CU]);
          }
        });
      } finally {
        await c.end();
      }
    });

    it('refuses a self-run that waited for an approve, which committed first', async () => {
      await withPair(async (a, b) => {
        const seeded = await seedCommitted(a);

        await a.query('BEGIN');
        await asRole(a, API_ROLE, CU);
        await a.query(DECIDE_SQL, [REPO_KEY, [seeded.hash]]);
        // The open approve holds the repository's advisory lock.
        await b.query('BEGIN');
        expect(await repoLockFree(b)).toBe(false);

        await asRole(b, PLAN_ROLE, CU);
        const sql = 'SELECT runtime.plan_record_checks($1, $2::jsonb, false) AS r';
        const selfRun = send(b, sql, [seeded.task, JSON.stringify(verifyArgs(seeded))]);
        await a.query('COMMIT');
        await expect(selfRun()).rejects.toMatchObject({
          code: PLAN_REFUSAL_STATE,
          message: 'plan_checks_approved',
        });
        await b.query('ROLLBACK');

        const read = await committed(a, async () => ({
          checks: await checkRows(a, CU, seeded.planId),
          approved: await asOwner(a, CU, 'SELECT id FROM runtime.repo_check WHERE user_id = $1', [
            CU,
          ]),
        }));
        expect(read.checks).toEqual([]);
        expect(read.approved).toEqual([{ id: 'unit' }]);
      });
    });

    it('lets an approve that waited for a self-run proceed after the results are recorded', async () => {
      await withPair(async (a, b) => {
        await committed(a, async () => {
          await asOwner(a, CU, 'DELETE FROM runtime.repo_check WHERE user_id = $1', [CU]);
        });
        const seeded = await seedCommitted(a);

        await b.query('BEGIN');
        const out = await callPlan(b, CU, 'record_checks', seeded.task, verifyArgs(seeded));
        expect(out).toMatchObject({ passed: true, done: ['t1'] });
        // The open self-run holds the repository's advisory lock.
        await a.query('BEGIN');
        expect(await repoLockFree(a)).toBe(false);

        await asRole(a, API_ROLE, CU);
        const approve = send<Row>(a, DECIDE_SQL, [REPO_KEY, [seeded.hash]]);
        await b.query('COMMIT');
        expect(await approve()).toEqual({ approved: ['unit'], rejected: [] });
        await a.query('COMMIT');

        const sql = `SELECT c.source, c.at <= k.approved_at AS before_approval
        FROM runtime.plan_check c, runtime.repo_check k
        WHERE c.plan_id = $1 AND k.user_id = c.user_id AND k.id = 'unit'`;
        const rows = await committed(a, () => asOwner(a, CU, sql, [seeded.planId]));
        expect(rows).toEqual([{ source: 'self', before_approval: true }]);
      });
    });
  },
);
