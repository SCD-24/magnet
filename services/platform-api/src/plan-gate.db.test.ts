/**
 * The gate routes (plan-gate.ts) and the Developer default (dev-gate-default.ts) over real
 * Postgres, called as a test role that inherits platform_api_plans and platform_api_reader, like
 * the deployed service role: the acknowledgement of the commit the user saw, a stale commit, the
 * gate switches and their step-up rule, an agent that is not the caller's, the default that
 * never overwrites a row, and a stale switch-off without a step-up that waits for a concurrent
 * switch-on and is refused instead of undoing it.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock first,
 * as planTx (packages/db/src/__fixtures__/plan.ts, not exported to this service) does: other test
 * files re-apply the plan migrations, whose DDL locks the plan tables. The routes' own
 * transactions become savepoints. The race test runs two real transactions on two connections
 * instead; it holds the migration lock on a third for its whole run and deletes its rows after.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { DEVELOPER_SETUP_KEY } from '@magnet/api-contract/setups';
import { createPool, migrate } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STEP_UP_ACR } from './channels.js';
import { defaultDevGate } from './dev-gate-default.js';
import { dispatchPlanGate } from './plan-gate.js';
import type { PlanGateDeps } from './plan-gate.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_plan_gate_test';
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
  VALUES ($1, $2, $3, 'git.example.org/team/app', 'team/app', 'Fix the parser.', 'The goal.')`;
const GATE_SQL = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
  VALUES ($1, $2, $3, $4, '[{"id":"check_files","ok":false,"detail":"package.json"}]')`;
const GATE_ROW_SQL = `SELECT state, acked_commit, acked_at IS NOT NULL AS acked,
    clauses->0->>'ok' AS ok FROM runtime.plan_gate WHERE plan_id = $1`;
const SETTING_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, 'agent', $2, 'require_gate', to_jsonb($3::boolean))
  ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value`;
const SETTING_ROW_SQL = `SELECT
    coalesce(bool_or(value = 'true') FILTER (WHERE key = 'require_gate'), false) AS require_gate,
    coalesce(bool_or(value = 'true') FILTER (WHERE key = 'force_with_lease'), false)
      AS force_with_lease
  FROM runtime.dev_setting WHERE scope = 'agent' AND scope_id = $1 HAVING count(*) > 0`;
const REQUIRE_OFF_SQL = `UPDATE runtime.dev_setting SET value = 'false'
  WHERE scope = 'agent' AND key = 'require_gate'`;
const COMMIT = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);

/** The routes' transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT plan_gate',
  COMMIT: 'RELEASE SAVEPOINT plan_gate',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT plan_gate',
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
  return (await c.query<Record<string, unknown>>(sql, params)).rows;
}

function request(method: string, url: string, body: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return Object.assign(Readable.from(raw), { method, url }) as unknown as IncomingMessage;
}

describe.skipIf(databaseUrl === undefined)('gate routes (requires DATABASE_URL)', () => {
  const user = ulid();
  const other = ulid();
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

  /** One request as `user`; the registry owns the agent unless `owned` is false. */
  async function call(
    pool: pg.Pool,
    method: string,
    url: string,
    body?: unknown,
    acr?: string,
    owned = true,
  ) {
    const getAgent = owned
      ? vi.fn(() => Promise.resolve({}))
      : vi.fn(() => Promise.reject(new ConnectError('no agent', Code.NotFound)));
    const agents = { getAgent } as unknown as Client<typeof Agents>;
    const deps: PlanGateDeps = { pool, agents, nativeDevelopment: true };
    const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
    const req = request(method, url, body);
    const authTime = acr === STEP_UP_ACR ? Math.floor(Date.now() / 1000) : undefined;
    await dispatchPlanGate(
      deps,
      { userId: user, acr, authTime },
      req,
      url,
      res as unknown as ServerResponse,
    );
    return {
      status: res.writeHead.mock.calls[0]?.[0] as number,
      body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
    };
  }

  /** A plan of `owner` with a gate in `state` at COMMIT. */
  async function gated(c: pg.Client, state: string, owner = user): Promise<string> {
    const id = ulid();
    await asOwner(c, owner, PLAN_SQL, [id, owner, agent]);
    await asOwner(c, owner, GATE_SQL, [id, owner, COMMIT, state]);
    return id;
  }

  const gateOf = async (c: pg.Client, id: string) =>
    (await asOwner(c, user, GATE_ROW_SQL, [id]))[0];
  const settingOf = async (c: pg.Client) => (await asOwner(c, user, SETTING_ROW_SQL, [agent]))[0];

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
  });
  afterAll(async () => {
    // The pool is unset when beforeAll failed; teardown must not throw over that setup error.
    await (admin as pg.Pool | undefined)?.end();
  });

  it('acknowledges the gate of the commit the user saw: it passes and the clause is ok', () =>
    planTx(async (c, pool) => {
      const id = await gated(c, 'needs_ack');
      const sent = await call(pool, 'POST', `/v1/plans/${id}/gate/acknowledge`, { commit: COMMIT });
      expect([sent.status, sent.body.state, sent.body.commit]).toEqual([200, 'passed', COMMIT]);
      expect(await gateOf(c, id)).toEqual({
        state: 'passed',
        acked_commit: COMMIT,
        acked: true,
        ok: 'true',
      });
    }));

  it('refuses a commit that is not the gate commit, and changes nothing', () =>
    planTx(async (c, pool) => {
      const id = await gated(c, 'needs_ack');
      const sent = await call(pool, 'POST', `/v1/plans/${id}/gate/acknowledge`, { commit: NEWER });
      expect([sent.status, sent.body.code]).toEqual([409, 'gate_changed']);
      expect(await gateOf(c, id)).toMatchObject({ state: 'needs_ack', acked: false });
    }));

  it('refuses a gate that does not wait, and answers 404 for another tenant plan', () =>
    planTx(async (c, pool) => {
      const passed = await gated(c, 'passed');
      const sent = await call(pool, 'POST', `/v1/plans/${passed}/gate/acknowledge`, {
        commit: COMMIT,
      });
      expect([sent.status, sent.body.code]).toEqual([409, 'gate_not_waiting']);
      const foreign = await gated(c, 'needs_ack', other);
      const denied = await call(pool, 'POST', `/v1/plans/${foreign}/gate/acknowledge`, {
        commit: COMMIT,
      });
      expect([denied.status, denied.body.code]).toEqual([404, 'plan_not_found']);
      expect((await asOwner(c, other, GATE_ROW_SQL, [foreign]))[0]?.state).toBe('needs_ack');
    }));

  it('round-trips the switches; switching on and the lease switch need no step-up', () =>
    planTx(async (c, pool) => {
      const url = `/v1/agents/${agent}/dev-gate`;
      expect((await call(pool, 'GET', url)).body).toEqual({
        require_gate: false,
        force_with_lease: false,
      });
      const on = await call(pool, 'PUT', url, { require_gate: true });
      expect([on.status, on.body]).toEqual([200, { require_gate: true, force_with_lease: false }]);
      const lease = await call(pool, 'PUT', url, { force_with_lease: true });
      expect(lease.body).toEqual({ require_gate: true, force_with_lease: true });
      expect((await call(pool, 'GET', url)).body).toEqual({
        require_gate: true,
        force_with_lease: true,
      });
      expect(await settingOf(c)).toEqual({ require_gate: true, force_with_lease: true });
    }));

  it('switches the requirement off only with a step-up, and changes nothing without one', () =>
    planTx(async (c, pool) => {
      await asOwner(c, user, SETTING_SQL, [user, agent, true]);
      const url = `/v1/agents/${agent}/dev-gate`;
      const refused = await call(pool, 'PUT', url, { require_gate: false, force_with_lease: true });
      expect([refused.status, refused.body.code]).toEqual([403, 'step_up_required']);
      expect(await settingOf(c)).toEqual({ require_gate: true, force_with_lease: false });
      const done = await call(pool, 'PUT', url, { require_gate: false }, STEP_UP_ACR);
      expect([done.status, done.body]).toEqual([
        200,
        { require_gate: false, force_with_lease: false },
      ]);
      expect(await settingOf(c)).toEqual({ require_gate: false, force_with_lease: false });
    }));

  it('answers 404 for an agent that is not the caller and writes no row', () =>
    planTx(async (c, pool) => {
      const url = `/v1/agents/${agent}/dev-gate`;
      const sent = await call(pool, 'PUT', url, { require_gate: true }, undefined, false);
      expect([sent.status, sent.body.code]).toEqual([404, 'not_found']);
      expect(await settingOf(c)).toBeUndefined();
    }));

  it('defaults a Developer agent to the gate once, never overwriting a row', () =>
    planTx(async (c, pool) => {
      const deps = { pool, nativeDevelopment: true };
      await defaultDevGate(deps, user, agent, 'qa');
      expect(await settingOf(c)).toBeUndefined();
      await defaultDevGate(deps, user, agent, DEVELOPER_SETUP_KEY);
      expect(await settingOf(c)).toEqual({ require_gate: true, force_with_lease: false });
      await asOwner(c, user, REQUIRE_OFF_SQL);
      await defaultDevGate(deps, user, agent, DEVELOPER_SETUP_KEY);
      expect(await settingOf(c)).toEqual({ require_gate: false, force_with_lease: false });
    }));

  /** A pool whose every client is its own connection as the test role; `hook` sees each statement
   * before it is sent. The connection is closed on release, so the role never leaks. */
  function rolePool(hook: (sql: string) => Promise<void> = () => Promise.resolve()): pg.Pool {
    const connect = async () => {
      const c = await admin.connect();
      await c.query(`SET ROLE ${TEST_ROLE}`);
      const query = async (sql: string, params?: unknown[]) => {
        await hook(sql);
        return c.query(sql, params);
      };
      return { query, release: () => c.release(true) };
    };
    return { connect } as unknown as pg.Pool;
  }

  /** A promise and the function that resolves it. */
  function latch(): { done: Promise<void>; open: () => void } {
    let open = () => undefined as void;
    const done = new Promise<void>((resolve) => (open = resolve));
    return { done, open };
  }

  it('makes a stale switch-off without a step-up wait for a switch-on and refuse it', async () => {
    const lock = await admin.connect();
    const url = `/v1/agents/${ulid()}/dev-gate`;
    const commit = latch();
    let tighten: ReturnType<typeof call> | undefined;
    try {
      // Committed transactions here, so the migration lock is held for the session instead.
      await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      const parked = latch();
      // The switch-on, with a step-up, parks with its write done and not yet committed.
      const parks = rolePool(async (sql) => {
        if (sql !== 'COMMIT') return;
        parked.open();
        await commit.done;
      });
      tighten = call(parks, 'PUT', url, { require_gate: true }, STEP_UP_ACR);
      await parked.done;
      // The stale request read require_gate false (no row) before the switch-on commits; the
      // switch-on commits once the stale one asks for the scope lock (or, unlocked, writes).
      const waits = /pg_advisory_xact_lock|dev_agent_setting_set/;
      const statements = rolePool(async (sql) => {
        if (waits.test(sql)) commit.open();
      });
      const stale = call(statements, 'PUT', url, { require_gate: false }, 'pwd');
      const [tightened, refused] = await Promise.all([tighten, stale]);
      expect(tightened.status).toBe(200);
      expect([refused.status, refused.body.code]).toEqual([403, 'step_up_required']);
      expect((await call(rolePool(), 'GET', url)).body['require_gate']).toBe(true);
    } finally {
      commit.open();
      // A throwing stale request must not leave the parked transaction, its connection or its
      // row locks open.
      await tighten?.catch(() => undefined);
      await lock.query('BEGIN');
      await lock.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await lock.query('DELETE FROM runtime.dev_setting WHERE user_id = $1', [user]);
      await lock.query('COMMIT');
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  });
});
