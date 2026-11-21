import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadBudgets, recentDurations } from './plan-run-budget.js';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts; every transaction here takes it first. */
const MIGRATION_LOCK_KEY = 7_421_001;
const FULL = 'pnpm test';
const AFFECTED = 'pnpm test --changed {base}';

/** One stored result of a verify run, `ageH` hours old. */
interface Row {
  check?: string;
  command?: string;
  ms: number;
  ageH: number;
  attempt?: number;
  exit?: number;
  timedOut?: boolean;
  ran?: boolean;
  scriptChanged?: boolean;
  kind?: string;
}

/*
 * Rows are seeded in committed transactions that take the migration lock first (as the store's
 * owner, the way plan-run.db.test.ts does) and deleted again in afterAll. The history is read as
 * runtime_service, the role of the activity.
 */
describe.skipIf(!DATABASE_URL)('recentDurations against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, agentB] = [ulid(), ulid(), ulid(), ulid()];
  const plans: { user: string; id: string; key: string }[] = [];

  const owner = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('SET LOCAL ROLE runtime_owner');
      return fn(c);
    });

  const insertRow = async (
    c: pg.PoolClient,
    s: { user: string; agent: string; plan: string },
    r: Row,
  ) => {
    const run = ulid();
    await c.query(
      `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, scope, state, created_at)
       VALUES ($1, $2, $3, $4, $5, 'wave', 'passed', now() - $6::numeric * interval '1 hour')`,
      [run, s.user, s.agent, s.plan, r.kind ?? 'verify', r.ageH],
    );
    await c.query(
      `INSERT INTO runtime.verify_result
         (run_id, user_id, check_id, attempt, tier, command, exit_code, duration_ms, timed_out, ran, script_changed)
       VALUES ($1, $2, $3, $4, 'fast', $5, $6, $7, $8, $9, $10)`,
      [
        ...[run, s.user, r.check ?? 'unit', r.attempt ?? 1, r.command ?? FULL],
        ...[r.exit ?? 0, r.ms, r.timedOut ?? false, r.ran ?? true, r.scriptChanged ?? false],
      ],
    );
  };

  /** A plan of a fresh repository where `user` approved the check `unit` and `lint`, and `rows`. */
  const seed = (
    user: string,
    agent: string,
    rows: Row[],
    key = `git.example.org/team/b-${ulid()}`,
  ) =>
    owner(user, async (c) => {
      const plan = ulid();
      plans.push({ user, id: plan, key });
      await c.query(
        `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status, branch)
         VALUES ($1, $2, $3, $4, 'b', 'do it', 'done', 'open', 'feat/x')`,
        [plan, user, agent, key],
      );
      for (const id of ['unit', 'lint']) {
        await c.query(
          `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256, approval_hash, timeout_s)
           VALUES ($1, $2, $3, 'fast', $4, $5, $6, 600)`,
          [user, key, id, id === 'unit' ? FULL : 'pnpm lint', 'e'.repeat(64), 'a'.repeat(64)],
        );
      }
      for (const r of rows) await insertRow(c, { user, agent, plan }, r);
      return key;
    });

  const asRuntime = async <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
    const lock = await admin.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await withUserContext(runtime, user, fn);
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  };

  const read = (user: string, key: string, ids = ['unit']) =>
    asRuntime(user, (c) => recentDurations(c, key, ids));

  const seedUser = (user: string, agent: string) =>
    withUserContext(admin, user, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `m-${user}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agent,
        user,
      ]);
    });

  beforeAll(async () => {
    await seedUser(userA, agentA);
    await seedUser(userB, agentB);
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const p of plans) {
      await owner(p.user, async (c) => {
        await c.query('DELETE FROM runtime.plan WHERE id = $1', [p.id]);
        await c.query('DELETE FROM runtime.repo_check WHERE repo_key = $1', [p.key]);
      });
    }
    for (const [user, agent] of [
      [userA, agentA],
      [userB, agentB],
    ] as const) {
      await withUserContext(admin, user, async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
    await runtime.end();
    await admin.end();
  }, TIMEOUT_MS);

  it(
    'returns only first-attempt passes of the check that ran its full command, newest first',
    async () => {
      const key = await seed(userA, agentA, [
        ...[
          { ms: 4000, ageH: 4 },
          { ms: 1000, ageH: 1 },
          { ms: 3000, ageH: 3 },
        ],
        ...[
          { ms: 2000, ageH: 2 },
          { ms: 9001, ageH: 9, attempt: 2 },
        ],
        ...[
          { ms: 9002, ageH: 0.5, exit: 1 },
          { ms: 9003, ageH: 0.6, timedOut: true },
        ],
        ...[
          { ms: 9004, ageH: 0.7, ran: false },
          { ms: 9005, ageH: 0.8, scriptChanged: true },
        ],
        ...[
          { ms: 9006, ageH: 0.9, kind: 'gate' },
          { ms: 5000, ageH: 5, check: 'lint', command: 'pnpm lint' },
        ],
      ]);
      expect(await read(userA, key, ['unit', 'lint'])).toEqual(
        new Map([
          ['unit', [1000, 2000, 3000, 4000]],
          ['lint', [5000]],
        ]),
      );
    },
    TIMEOUT_MS,
  );

  it(
    'excludes an affected run: its passing result is not listed and does not move the median',
    async () => {
      const fulls = [10, 11, 12].map((s, i) => ({ ms: s * 1000, ageH: 10 + i }));
      const withAffected = await seed(userA, agentA, [
        ...fulls,
        { ms: 1000, ageH: 1, command: AFFECTED },
        { ms: 1000, ageH: 2, command: AFFECTED },
      ]);
      const without = await seed(userA, agentA, fulls);
      expect(await read(userA, withAffected)).toEqual(
        new Map([['unit', [10_000, 11_000, 12_000]]]),
      );
      const budgetOf = async (key: string) => {
        const run = { plan: { repoKey: key } } as Pick<PlanRunRow, 'plan'>;
        const unit = { id: 'unit', tier: 'fast' } as ApprovedCheck;
        return asRuntime(userA, (c) => loadBudgets(c, run, [unit], 50));
      };
      expect(await budgetOf(withAffected)).toEqual(await budgetOf(without));
      expect((await budgetOf(withAffected)).get('unit')).toEqual({
        medianMs: 11_000,
        budgetMs: 16_500,
      });
    },
    TIMEOUT_MS,
  );

  it(
    'keeps the newest 10 per check',
    async () => {
      const rows = Array.from({ length: 12 }, (_, i) => ({ ms: (i + 1) * 1000, ageH: i + 1 }));
      const key = await seed(userA, agentA, rows);
      const durations = (await read(userA, key)).get('unit');
      expect(durations).toEqual(Array.from({ length: 10 }, (_, i) => (i + 1) * 1000));
    },
    TIMEOUT_MS,
  );

  it(
    'returns nothing of another user for the same repository key',
    async () => {
      const key = await seed(userA, agentA, [{ ms: 1000, ageH: 1 }]);
      await seed(
        userB,
        agentB,
        [
          { ms: 7000, ageH: 1 },
          { ms: 8000, ageH: 2 },
        ],
        key,
      );
      expect(await read(userA, key)).toEqual(new Map([['unit', [1000]]]));
      expect(await read(userB, key)).toEqual(new Map([['unit', [7000, 8000]]]));
    },
    TIMEOUT_MS,
  );

  it(
    'has no entry for a check without history',
    async () => {
      const key = await seed(userA, agentA, []);
      expect((await read(userA, key)).size).toBe(0);
    },
    TIMEOUT_MS,
  );
});
