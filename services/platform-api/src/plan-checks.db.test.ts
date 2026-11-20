/**
 * The plan check routes (plan-checks.ts through plans.ts) over real Postgres RLS, called as a test
 * role that inherits platform_api_plans and platform_api_reader, like the deployed service role:
 * proposals decided on one request, another tenant's hash refused as unknown, a check switched
 * off and removed, and the "no checks" setting.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock first,
 * as planTx (packages/db/src/__fixtures__/plan.ts, not exported to this service) does: other test
 * files re-apply the plan migrations, whose DDL locks the plan tables. The routes' own
 * transactions become savepoints. Rows are seeded as the store's owner, the way
 * packages/db/src/__fixtures__/repo-checks.ts seeds them (copied, not imported).
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { PlanChecksView, PlanDetail } from '@magnet/api-contract/plan-view';
import { createPool, migrate } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatchPlans } from './plans.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_plan_checks_test';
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
/** A pending proposal with the script hash and approval hash the store computes; returns the hash. */
const PROPOSAL_SQL = `INSERT INTO runtime.repo_check_proposal (user_id, repo_key, approval_hash,
    check_id, tier, command, script_text, script_sha256, timeout_s, agent_id)
  SELECT $1, $2, runtime.repo_check_hash('fast', $4, h.sha, NULL, NULL, 600), $3, 'fast', $4, $5,
    h.sha, 600, $6
  FROM (SELECT encode(sha256(convert_to($5::text, 'UTF8')), 'hex') AS sha) h
  RETURNING approval_hash`;
const CHECK_SQL = `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256,
    approval_hash, timeout_s)
  SELECT $1, $2, $3, 'fast', 'pnpm test', h.sha,
    runtime.repo_check_hash('fast', 'pnpm test', h.sha, NULL, NULL, 600), 600
  FROM (SELECT encode(sha256(''::bytea), 'hex') AS sha) h`;
const PROPOSAL_STATE_SQL = `SELECT check_id, state FROM runtime.repo_check_proposal
  WHERE user_id = $1 ORDER BY check_id`;

/** The routes' transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT plan_checks',
  COMMIT: 'RELEASE SAVEPOINT plan_checks',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT plan_checks',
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

/** Runs `sql` as the store's owner under `user`; answers its rows. */
async function asOwner(c: pg.Client, user: string, sql: string, params: unknown[] = []) {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
  return (await c.query<Record<string, string>>(sql, params)).rows;
}

/** One tenant's repository: its plan, and seeds of its proposals and approved checks. */
function seeder(c: pg.Client, user: string, repoKey: string) {
  const agent = ulid();
  const plan = async (): Promise<string> => {
    const id = ulid();
    await asOwner(c, user, PLAN_SQL, [id, user, agent, repoKey]);
    return id;
  };
  const proposal = async (checkId: string, command = 'pnpm test'): Promise<string> => {
    const params = [user, repoKey, checkId, command, `script of ${checkId}`, agent];
    return (await asOwner(c, user, PROPOSAL_SQL, params))[0]?.approval_hash ?? '';
  };
  const check = (id: string) => asOwner(c, user, CHECK_SQL, [user, repoKey, id]);
  return { plan, proposal, check };
}

/** Calls a Plan route as `user` with the flag on; answers the status and the parsed body. */
async function call(pool: pg.Pool, user: string, method: string, path: string, body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), {
    method,
    url: path,
  }) as unknown as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const deps = { pool, nativeDevelopment: true };
  await dispatchPlans(deps, user, req, path, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
  };
}

describe.skipIf(databaseUrl === undefined)('Plan checks routes (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const repoKey = `git.example.org/${ulid()}`;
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

  it('approves two proposals and rejects one in one request, and the detail shows the checks', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, repoKey);
      const plan = await seed.plan();
      const [one, two, three] = [
        await seed.proposal('one'),
        await seed.proposal('two'),
        await seed.proposal('three'),
      ];
      const before = PlanDetail.parse((await call(pool, userA, 'GET', `/v1/plans/${plan}`)).body);
      expect([before.needs, before.check_setup?.pending.length]).toEqual(['checks', 3]);
      const body = { approve: [one, two], reject: [three] };
      const { status, body: answer } = await call(
        pool,
        userA,
        'POST',
        `/v1/plans/${plan}/checks/decision`,
        body,
      );
      expect(status).toBe(200);
      const view = PlanChecksView.parse(answer);
      expect(view.approved.map((k) => k.id)).toEqual(['one', 'two']);
      expect(view.pending).toEqual([]);
      const states = await asOwner(c, userA, PROPOSAL_STATE_SQL, [userA]);
      expect(states).toEqual([{ check_id: 'three', state: 'rejected' }]);
      const after = PlanDetail.parse((await call(pool, userA, 'GET', `/v1/plans/${plan}`)).body);
      expect(after.needs).toBeNull();
      expect(after.check_setup?.approved.map((k) => k.id)).toEqual(['one', 'two']);
    }));

  it("answers 404 check_unknown for a hash of another user's proposal and changes nothing", () =>
    planTx(async (c, pool) => {
      const mine = seeder(c, userA, repoKey);
      const plan = await mine.plan();
      const own = await mine.proposal('own');
      const foreign = await seeder(c, userB, repoKey).proposal('theirs');
      const path = `/v1/plans/${plan}/checks/decision`;
      const { status, body } = await call(pool, userA, 'POST', path, {
        approve: [own, foreign],
        reject: [],
      });
      expect([status, body.code]).toEqual([404, 'check_unknown']);
      const view = PlanChecksView.parse(
        await call(pool, userA, 'GET', `/v1/plans/${plan}`).then((r) => r.body.check_setup),
      );
      expect([view.approved, view.pending.map((p) => p.check_id)]).toEqual([[], ['own']]);
      const theirs = await asOwner(c, userB, PROPOSAL_STATE_SQL, [userB]);
      expect(theirs).toEqual([{ check_id: 'theirs', state: 'pending' }]);
    }));

  it("answers 404 plan_not_found for all four routes on another tenant's plan", () =>
    planTx(async (c, pool) => {
      const mine = seeder(c, userA, repoKey);
      const plan = await mine.plan();
      const hash = await mine.proposal('own');
      await mine.check('unit');
      const base = `/v1/plans/${plan}/checks`;
      const routes: [string, string, unknown][] = [
        ['POST', `${base}/decision`, { approve: [hash], reject: [] }],
        ['PATCH', `${base}/unit`, { enabled: false }],
        ['DELETE', `${base}/unit`, undefined],
        ['PUT', `${base}/setting`, { no_checks: true }],
      ];
      for (const [method, path, body] of routes) {
        const answer = await call(pool, userB, method, path, body);
        expect([answer.status, answer.body.code]).toEqual([404, 'plan_not_found']);
      }
      const left = await asOwner(c, userA, PROPOSAL_STATE_SQL, [userA]);
      expect(left).toEqual([{ check_id: 'own', state: 'pending' }]);
    }));

  it('switches a check off, sets its paths and removes it', () =>
    planTx(async (c, pool) => {
      const seed = seeder(c, userA, repoKey);
      const plan = await seed.plan();
      await seed.check('unit');
      const path = `/v1/plans/${plan}/checks/unit`;
      const off = await call(pool, userA, 'PATCH', path, { enabled: false });
      expect(off.status).toBe(200);
      expect(PlanChecksView.parse(off.body).approved[0]).toMatchObject({
        id: 'unit',
        enabled: false,
      });
      const paths = await call(pool, userA, 'PATCH', path, { paths: ['src', 'lib'] });
      expect(PlanChecksView.parse(paths.body).approved[0]).toMatchObject({
        enabled: false,
        paths: ['src', 'lib'],
      });
      const gone = await call(pool, userA, 'DELETE', path);
      expect(PlanChecksView.parse(gone.body).approved).toEqual([]);
      const again = await call(pool, userA, 'DELETE', path);
      expect([again.status, again.body.code]).toEqual([404, 'check_unknown']);
    }));

  it('sets and clears the no-checks setting of the plan repository only', () =>
    planTx(async (c, pool) => {
      const plan = await seeder(c, userA, repoKey).plan();
      const otherPlan = await seeder(c, userA, `${repoKey}-other`).plan();
      const path = `/v1/plans/${plan}/checks/setting`;
      const on = await call(pool, userA, 'PUT', path, { no_checks: true });
      expect(PlanChecksView.parse(on.body)).toMatchObject({ repo_key: repoKey, no_checks: true });
      const other = await call(pool, userA, 'GET', `/v1/plans/${otherPlan}`);
      expect(PlanDetail.parse(other.body).check_setup?.no_checks).toBe(false);
      const off = await call(pool, userA, 'PUT', path, { no_checks: false });
      expect(PlanChecksView.parse(off.body).no_checks).toBe(false);
    }));
});
