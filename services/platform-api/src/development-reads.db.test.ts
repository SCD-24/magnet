import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Client } from '@connectrpc/connect';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STEP_UP_ACR } from './channels.js';
import { dispatchDevSettings } from './dev-settings.js';
import { dispatchDevelopment } from './development.js';
import { loadPlanChecks } from './plan-checks-store.js';
import { dispatchPlanGate } from './plan-gate.js';
import { loadPlanGate } from './plan-gate-store.js';
import { dispatchPlans } from './plans.js';

const databaseUrl = process.env.DATABASE_URL;
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_development_reads_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const REPO_KEY = 'git.example.org/team/app';
const PLAN_SQL = `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal)
  VALUES ($1, $2, $3, '${REPO_KEY}', 'team/app', 'Fix the parser.', 'The goal.')`;
const GATE_SQL = `INSERT INTO runtime.plan_gate (plan_id, user_id, commit_sha, state, clauses)
  VALUES ($1, $2, $3, 'needs_ack', '[]')`;
const COMMIT = 'a'.repeat(40);
const ME_URL = '/v1/me/development';

const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT development_reads',
  COMMIT: 'RELEASE SAVEPOINT development_reads',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT development_reads',
};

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

async function asOwner(c: pg.Client, user: string, sql: string, params: unknown[]) {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
  await c.query(sql, params);
}

type Dispatch = (req: IncomingMessage, path: string, res: ServerResponse) => Promise<void> | null;

async function send(dispatch: Dispatch, method: string, url: string, body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), { method, url }) as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  await dispatch(req, url, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
  };
}

describe.skipIf(databaseUrl === undefined)('development reads (requires DATABASE_URL)', () => {
  const user = ulid();
  const agent = ulid();
  const plan = ulid();
  const gateUrl = `/v1/agents/${agent}/dev-gate`;
  let admin: pg.Pool;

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

  function routes(pool: pg.Pool, acr?: string) {
    const agents = { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>;
    const deps = { pool, agents, nativeDevelopment: true };
    const authTime = acr === STEP_UP_ACR ? Math.floor(Date.now() / 1000) : undefined;
    const caller = { userId: user, acr, authTime };
    return {
      development: (...a: [string, string, unknown?]) =>
        send((req, path, res) => dispatchDevelopment(deps, caller, req, path, res), ...a),
      gate: (...a: [string, string, unknown?]) =>
        send((req, path, res) => dispatchPlanGate(deps, caller, req, path, res), ...a),
      plans: (...a: [string, string, unknown?]) =>
        send((req, path, res) => dispatchPlans(deps, user, req, path, res), ...a),
      settings: (...a: [string, string, unknown?]) =>
        send((req, path, res) => dispatchDevSettings(deps, user, req, path, res), ...a),
    };
  }

  const gateParts = async (pool: pg.Pool) => {
    const key = { id: plan, agent_id: agent, repo_key: REPO_KEY, status: 'working' };
    const gates = await withUserContext(pool, user, (c) => loadPlanGate(c, key));
    return [gates.gate?.required, gates.dev_gate.require_gate];
  };

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
  });
  afterAll(async () => {
    await (admin as pg.Pool | undefined)?.end();
  });

  it('shows the user-level requirement for an agent without a value, until its own switch is off', () =>
    planTx(async (c, pool) => {
      await asOwner(c, user, PLAN_SQL, [plan, user, agent]);
      await asOwner(c, user, GATE_SQL, [plan, user, COMMIT]);
      const asUser = routes(pool);
      expect(await gateParts(pool)).toEqual([false, false]);
      const set = await asUser.development('PUT', ME_URL, { set: { require_gate: true } });
      expect(set.status).toBe(200);
      expect(await gateParts(pool)).toEqual([true, true]);
      expect((await asUser.gate('GET', gateUrl)).body.require_gate).toBe(true);
      const refused = await asUser.gate('PUT', gateUrl, { require_gate: false });
      expect([refused.status, refused.body.code]).toEqual([403, 'step_up_required']);
      expect(await gateParts(pool)).toEqual([true, true]);
      const off = await routes(pool, STEP_UP_ACR).gate('PUT', gateUrl, { require_gate: false });
      expect([off.status, off.body.require_gate]).toEqual([200, false]);
      expect(await gateParts(pool)).toEqual([false, false]);
      const mine = await asUser.development('GET', ME_URL);
      expect(mine.body.values).toMatchObject({ require_gate: { value: true, source: 'user' } });
    }));

  it('reads no_checks of the repository and the follow-up values of the user back', () =>
    planTx(async (c, pool) => {
      await asOwner(c, user, PLAN_SQL, [plan, user, agent]);
      const asUser = routes(pool);
      const checks = () =>
        withUserContext(pool, user, (cl) => loadPlanChecks(cl, { id: plan, repo_key: REPO_KEY }));
      expect((await checks()).no_checks).toBe(false);
      const set = await asUser.plans('PUT', `/v1/plans/${plan}/checks/setting`, {
        no_checks: true,
      });
      expect(set.status).toBe(200);
      expect((await checks()).no_checks).toBe(true);
      const body = { follow_up: false, follow_up_days: 12 };
      expect((await asUser.settings('PUT', '/v1/me/dev-settings', body)).body).toEqual(body);
      expect((await asUser.settings('GET', '/v1/me/dev-settings')).body).toEqual(body);
      await asUser.development('PUT', ME_URL, { set: { follow_up_days: 3 } });
      const read = await asUser.settings('GET', '/v1/me/dev-settings');
      expect(read.body).toEqual({ follow_up: false, follow_up_days: 3 });
    }));
});
