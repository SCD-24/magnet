/**
 * The plan action routes (plan-actions.ts through plans.ts) over real Postgres RLS, called as a
 * test role that inherits platform_api_plans and platform_api_reader, like the deployed service
 * role: approve, clear risk, acknowledge a finding, and another tenant's plan refused as unknown.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock first,
 * as planTx (packages/db/src/__fixtures__/plan.ts, not exported to this service) does: other test
 * files re-apply the plan migrations, whose DDL locks the plan tables. The routes' own
 * transactions become savepoints.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { PlanDetail } from '@magnet/api-contract/plan-view';
import { createPool, migrate } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatchPlans } from './plans.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_plan_actions_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
/** A plan that declares one risk flag and so waits for an approval. */
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal,
    risk, approval_required)
  VALUES ($1, $2, $3, $4, 'team/app', 'Fix the parser.', 'The parser accepts empty input.',
    '{"deletes_data": true}', true)`;
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
  VALUES ($1, $2, $3, repeat('a', 40), repeat('b', 40))`;
/** A finding closed with a reason, which waits for the user's acknowledgement. */
const FINDING_SQL = `INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity,
    text, status, resolution_reason, ack_required)
  VALUES ($1, $2, $3, $4, 'blocking', 'Empty input crashes.', 'resolved', 'Not reachable.', true)`;
const SET_ACKED_SQL = `UPDATE runtime.plan_finding SET acked_at = '2026-01-01T00:00:00Z'
  WHERE id = $1`;

/** The routes' transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT plan_actions',
  COMMIT: 'RELEASE SAVEPOINT plan_actions',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT plan_actions',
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

/** Seeds one plan of `user`, with a finding that waits for an acknowledgement unless `bare`. */
async function seedPlan(c: pg.Client, user: string, bare = false) {
  const [plan, review, finding] = [ulid(), ulid(), ulid()];
  await asOwner(c, user, PLAN_SQL, [plan, user, ulid(), `git.example.org/${ulid()}`]);
  if (bare) return { plan, finding };
  await asOwner(c, user, REVIEW_SQL, [review, plan, user]);
  await asOwner(c, user, FINDING_SQL, [finding, plan, user, review]);
  return { plan, finding };
}

/** Calls a Plan route as `user`; answers the status and the parsed body. */
async function call(pool: pg.Pool, user: string, method: string, path: string, body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), {
    method,
    url: path,
  }) as unknown as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  await dispatchPlans({ pool }, user, req, path, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
  };
}

/** The plan's detail as `user` reads it. */
async function detail(pool: pg.Pool, user: string, plan: string): Promise<PlanDetail> {
  const { status, body } = await call(pool, user, 'GET', `/v1/plans/${plan}`);
  expect(status).toBe(200);
  return PlanDetail.parse(body);
}

describe.skipIf(databaseUrl === undefined)('Plan actions (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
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

  it('approves the version shown: the detail has approved_at and needs nothing', () =>
    planTx(async (c, pool) => {
      const { plan } = await seedPlan(c, userA, true);
      const before = await detail(pool, userA, plan);
      expect(before).toMatchObject({ needs: 'approval', approved_at: null });
      const { status, body } = await call(pool, userA, 'POST', `/v1/plans/${plan}/approve`, {
        version: before.version,
      });
      expect(status).toBe(200);
      const after = PlanDetail.parse(body);
      expect(after.approved_at).not.toBeNull();
      expect(after.needs).toBeNull();
    }));

  it('refuses a stale version with 409 plan_changed and leaves the plan unapproved', () =>
    planTx(async (c, pool) => {
      const { plan } = await seedPlan(c, userA);
      const { status, body } = await call(pool, userA, 'POST', `/v1/plans/${plan}/approve`, {
        version: 'stale',
      });
      expect([status, body.code]).toEqual([409, 'plan_changed']);
      expect((await detail(pool, userA, plan)).approved_at).toBeNull();
    }));

  it('clearing the only flag leaves nothing to approve', () =>
    planTx(async (c, pool) => {
      const { plan } = await seedPlan(c, userA);
      const { version } = await detail(pool, userA, plan);
      const { status, body } = await call(pool, userA, 'POST', `/v1/plans/${plan}/risk/clear`, {
        flags: ['deletes_data'],
        version,
      });
      expect(status).toBe(200);
      const after = PlanDetail.parse(body);
      expect(after).toMatchObject({ approval_required: false, needs: 'acknowledgement' });
      expect(after.risk.deletes_data).toBe(false);
    }));

  it('acknowledges a finding once: a repeat answers 200 with the stored time', () =>
    planTx(async (c, pool) => {
      const { plan, finding } = await seedPlan(c, userA);
      const path = `/v1/plans/${plan}/findings/${finding}/acknowledge`;
      const first = await call(pool, userA, 'POST', path, {});
      expect(first.status).toBe(200);
      expect(PlanDetail.parse(first.body).findings[0]?.acked_at).not.toBeNull();
      // A stored time unlike this transaction's now(): a repeat that wrote again would differ.
      await asOwner(c, userA, SET_ACKED_SQL, [finding]);
      const again = await call(pool, userA, 'POST', path, {});
      expect(again.status).toBe(200);
      const acked = PlanDetail.parse(again.body).findings[0]?.acked_at;
      expect(new Date(acked ?? '').toISOString()).toBe('2026-01-01T00:00:00.000Z');
    }));

  it("answers 404 plan_not_found for all three actions on another tenant's plan", () =>
    planTx(async (c, pool) => {
      const { plan, finding } = await seedPlan(c, userA);
      const { version } = await detail(pool, userA, plan);
      const actions: [string, unknown][] = [
        [`/v1/plans/${plan}/approve`, { version }],
        [`/v1/plans/${plan}/risk/clear`, { flags: ['deletes_data'], version }],
        [`/v1/plans/${plan}/findings/${finding}/acknowledge`, {}],
      ];
      for (const [path, body] of actions) {
        const answer = await call(pool, userB, 'POST', path, body);
        expect([answer.status, answer.body.code]).toEqual([404, 'plan_not_found']);
      }
      const unknown = await call(pool, userB, 'POST', `/v1/plans/${ulid()}/approve`, { version });
      expect(unknown).toEqual(
        await call(pool, userB, 'POST', `/v1/plans/${plan}/approve`, { version }),
      );
      const after = await detail(pool, userA, plan);
      expect(after).toMatchObject({ approved_at: null, approval_required: true });
      expect(after.findings[0]?.acked_at).toBeNull();
    }));
});
