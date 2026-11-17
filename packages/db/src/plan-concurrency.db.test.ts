import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY } from './migrate.js';
import { dbUrl, expectDenied, inTx, lockMigrationDdl, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  type PlanArgs,
  type PlanFn,
  PLAN_OWNER_ROLE,
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  type PlanSummary,
  seedTask,
} from './__fixtures__/plan.js';

/**
 * Two connections that commit: the locks of the plan functions only show between transactions.
 * The rows are committed under a tenant no other file uses and removed after the run.
 */
const U = randomUlid();
const PG_LOCK_NOT_AVAILABLE = '55P03';
const NOTES_BELOW_CAP = 99;
const NOTE_CAP = 100;
const NOTES_SQL = `INSERT INTO runtime.plan_note (id, plan_id, user_id, kind, text)
  SELECT runtime.plan_new_id(), $1, $2, 'note', 'n' FROM generate_series(1, $3)`;

type Created = { plan: PlanSummary; created: boolean };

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
 * Runs `fn` with two open connections; whatever they left uncommitted is rolled back.
 *
 * Other files re-apply the plan migrations under the migration lock, and that DDL deadlocks with a
 * plan function that runs outside the lock. The two connections here must run at the same time, so
 * they cannot both hold the exclusive lock, and a shared lock on each can hang: with a re-apply
 * queued between the two requests, the second waits for it while the test waits for the second.
 * So `a` alone takes the lock, for its session and before either connection touches a table, and
 * holds it over every transaction of the pair until it closes. `b` takes no migration lock.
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
    // Closing `a` releases its session lock.
    await Promise.all([a.end(), b.end()]);
  }
}

/**
 * Sends a plan function call in the open transaction of `c` and does not wait for the answer: the
 * call is expected to wait for a lock the other connection holds.
 */
async function send<T>(
  c: pg.Client,
  fn: PlanFn,
  taskId: string,
  args: PlanArgs,
): Promise<() => Promise<T>> {
  await asRole(c, PLAN_ROLE, U);
  const sql = `SELECT runtime.plan_${fn}($1, $2::jsonb, false) AS r`;
  const settled = Promise.allSettled([c.query<{ r: T }>(sql, [taskId, JSON.stringify(args)])]);
  return async () => {
    const [res] = await settled;
    if (res.status === 'rejected') throw res.reason;
    return res.value.rows[0]!.r;
  };
}

describe.skipIf(!dbUrl)('plan functions: locks between transactions (integration)', () => {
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
        await asOwner(c, U, 'DELETE FROM runtime.plan WHERE user_id = $1', [U]);
        await asOwner(c, U, 'DELETE FROM runtime.task WHERE user_id = $1', [U]);
      });
    } finally {
      await c.end();
    }
  });

  it('lands one of two concurrent notes at 99 and refuses the other with plan_cap', async () => {
    await withPair(async (a, b) => {
      const agent = randomUlid();
      const seeded = await committed(a, async () => {
        const tasks = [await seedTask(a, U, agent), await seedTask(a, U, agent)];
        const plan = (await callPlan(a, U, 'create', tasks[0]!, createArgs())).plan.id;
        await asOwner(a, U, NOTES_SQL, [plan, U, NOTES_BELOW_CAP]);
        return { plan, tasks };
      });
      const note = { plan: seeded.plan, text: 'The 100th.' };

      await a.query('BEGIN');
      await callPlan(a, U, 'note', seeded.tasks[0]!, note);
      // The first note holds the plan row: a row lock that a foreign key alone would not block.
      await b.query('BEGIN');
      await asRole(b, PLAN_OWNER_ROLE, U);
      const probe = 'SELECT 1 FROM runtime.plan WHERE id = $1 FOR NO KEY UPDATE NOWAIT';
      await expectDenied(b, probe, [seeded.plan], PG_LOCK_NOT_AVAILABLE);

      const second = await send(b, 'note', seeded.tasks[1]!, note);
      await a.query('COMMIT');
      await expect(second()).rejects.toMatchObject({
        code: PLAN_REFUSAL_STATE,
        message: 'plan_cap',
      });
      await b.query('ROLLBACK');

      const count = 'SELECT count(*)::int AS n FROM runtime.plan_note WHERE plan_id = $1';
      const rows = await committed(a, () => asOwner<{ n: number }>(a, U, count, [seeded.plan]));
      expect(rows[0]!.n).toBe(NOTE_CAP);
    });
  });

  it('creates one plan from two concurrent creates of one agent and repository', async () => {
    await withPair(async (a, b) => {
      const agent = randomUlid();
      const args = createArgs();
      const tasks = await committed(a, async () => [
        await seedTask(a, U, agent),
        await seedTask(a, U, agent),
      ]);

      await a.query('BEGIN');
      const first = await callPlan<Created>(a, U, 'create', tasks[0]!, args);
      expect(first.created).toBe(true);
      // The first create holds the advisory lock of the user, agent and repository key.
      await b.query('BEGIN');
      const key = `plan:${U}:${agent}:${String(args['repo_key'])}`;
      const lock = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS free';
      expect((await b.query<{ free: boolean }>(lock, [key])).rows[0]!.free).toBe(false);

      const second = await send<Created>(b, 'create', tasks[1]!, args);
      await a.query('COMMIT');
      const joined = await second();
      await b.query('COMMIT');
      expect(joined).toMatchObject({ created: false, plan: { id: first.plan.id } });

      const plans = 'SELECT id FROM runtime.plan WHERE user_id = $1 AND agent_id = $2';
      const links = 'SELECT role FROM runtime.plan_link WHERE plan_id = $1 ORDER BY role';
      const read = await committed(a, async () => ({
        plans: await asOwner(a, U, plans, [U, agent]),
        links: await asOwner(a, U, links, [first.plan.id]),
      }));
      expect(read.plans).toEqual([{ id: first.plan.id }]);
      expect(read.links).toEqual([{ role: 'continuation' }, { role: 'lead' }]);
    });
  });
});
