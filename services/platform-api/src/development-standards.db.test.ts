/**
 * The development standards routes (development-standards.ts) and the standards of the Plan detail
 * over real Postgres RLS, called as a test role that inherits platform_api_plans and
 * platform_api_reader, like the deployed service role: a round trip at the user and the agent
 * level, the stored row is the setting `standards` and the generic settings route never lists it,
 * a plan whose repo document loosens waits for the user (`needs` 'standards') until the decision,
 * and a decision at an old sha256 is refused.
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
import type { Client } from '@connectrpc/connect';
import { createPool, migrate } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatchDevelopment } from './development.js';
import { dispatchPlans } from './plans.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_standards_test';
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
const PLAN_TASK_SQL = `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title,
    brief, complexity, done_when)
  VALUES ($1, 't1', $2, 1, 1, 'A task', 'Change the parser.', 'low', 'The test passes.')`;
const REPO_SQL = 'SELECT runtime.repo_standard_put($1, $2, $3, $4::jsonb) AS r';
const SETTING_ROWS_SQL = `SELECT scope, scope_id, key, value FROM runtime.dev_setting
  WHERE user_id = $1 AND key = 'standards' ORDER BY scope`;
const ME_URL = '/v1/me/development/standards';
const USER_DOC = { coding: { max_file_lines: 400 } };
const AGENT_DOC = { testing: { tests_with_change: true } };
const LOOSER_DOC = { coding: { max_file_lines: 800 } };
const OLD_SHA = 'b'.repeat(64);

/** The routes' transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT standards',
  COMMIT: 'RELEASE SAVEPOINT standards',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT standards',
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

/** Runs `sql` as the plan store's owner under `user`; the rows. */
async function asOwner(c: pg.Client, user: string, sql: string, params: unknown[]) {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
  return (await c.query<Record<string, unknown>>(sql, params)).rows;
}

/** The fields of an answer these tests read. */
interface Body {
  code?: string;
  needs?: string | null;
  values: Record<string, unknown>;
  standards: {
    merged: { rules: { maxFileLines?: number } };
    repo: { sha256: string; state: string; loosens: unknown[] };
  };
}
type Sent = { status: number; body: Body };

/** What a handler sent through `res`. */
function sentOf(res: { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }): Sent {
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Body,
  };
}

/** One request as `user`; every agent is the caller's, the flag is on. */
async function call(pool: pg.Pool, user: string, method: string, url: string, body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), { method, url }) as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const agents = { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>;
  const deps = { pool, agents, nativeDevelopment: true };
  const path = new URL(url, 'http://x').pathname;
  const out =
    dispatchDevelopment(deps, { userId: user }, req, path, res as unknown as ServerResponse) ??
    dispatchPlans(deps, user, req, path, res as unknown as ServerResponse);
  await out;
  return sentOf(res);
}

describe.skipIf(databaseUrl === undefined)('development standards (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agent = ulid();
  const agentUrl = `/v1/agents/${agent}/development/standards`;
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

  /** A plan of `userA` for `agent` in a repository, with one task; its id. */
  async function seedPlan(c: pg.Client, repoKey = `git.example.org/${ulid()}`): Promise<string> {
    const id = ulid();
    await asOwner(c, userA, PLAN_SQL, [id, userA, agent, repoKey]);
    await asOwner(c, userA, PLAN_TASK_SQL, [id, userA]);
    return id;
  }

  /** Stores `doc` as the repo document of the plan's repository; its sha256. */
  async function putRepoDoc(c: pg.Client, repoKey: string, doc: unknown): Promise<string> {
    const rows = await asOwner(c, userA, REPO_SQL, [userA, agent, repoKey, JSON.stringify(doc)]);
    return (rows[0]?.r as { sha256: string }).sha256;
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

  it('round-trips the user and the agent document as the setting standards, never listed', () =>
    planTx(async (c, pool) => {
      expect((await call(pool, userA, 'GET', ME_URL)).body).toEqual({ doc: {} });
      expect((await call(pool, userA, 'PUT', ME_URL, { doc: USER_DOC })).status).toBe(200);
      expect((await call(pool, userA, 'PUT', agentUrl, { doc: AGENT_DOC })).status).toBe(200);
      expect((await call(pool, userA, 'GET', ME_URL)).body).toEqual({ doc: USER_DOC });
      expect((await call(pool, userA, 'GET', agentUrl)).body).toEqual({ doc: AGENT_DOC });
      expect((await call(pool, userB, 'GET', ME_URL)).body).toEqual({ doc: {} });
      const rows = await asOwner(c, userA, SETTING_ROWS_SQL, [userA]);
      expect(rows).toEqual([
        { scope: 'agent', scope_id: agent, key: 'standards', value: AGENT_DOC },
        { scope: 'user', scope_id: '', key: 'standards', value: USER_DOC },
      ]);
      const listed = await call(pool, userA, 'GET', '/v1/me/development');
      expect(Object.keys(listed.body.values)).not.toContain('standards');
      const empty = await call(pool, userA, 'PUT', agentUrl, { doc: {} });
      expect(empty.status).toBe(200);
      expect(await asOwner(c, userA, SETTING_ROWS_SQL, [userA])).toHaveLength(1);
      expect((await call(pool, userA, 'GET', agentUrl)).body).toEqual({ doc: {} });
    }));

  it('refuses an invalid document with 422 and stores nothing', () =>
    planTx(async (c, pool) => {
      const bad = { doc: { coding: { max_file_lines: 1 } } };
      const sent = await call(pool, userA, 'PUT', ME_URL, bad);
      expect([sent.status, sent.body.code]).toEqual([422, 'standards_invalid']);
      expect(await asOwner(c, userA, SETTING_ROWS_SQL, [userA])).toHaveLength(0);
    }));

  it('shows a loosening repo document as pending, applies it on approval and refuses an old hash', () =>
    planTx(async (c, pool) => {
      await call(pool, userA, 'PUT', ME_URL, { doc: USER_DOC });
      const repoKey = `git.example.org/${ulid()}`;
      const plan = await seedPlan(c, repoKey);
      const sha = await putRepoDoc(c, repoKey, LOOSER_DOC);
      const shown = await call(pool, userA, 'GET', `/v1/plans/${plan}`);
      expect(shown.body.needs).toBe('standards');
      expect(shown.body.standards.repo).toMatchObject({ sha256: sha, state: 'pending' });
      expect(shown.body.standards.repo.loosens).toEqual([
        { group: 'coding', key: 'max_file_lines', user_value: 400, repo_value: 800 },
      ]);
      const url = `/v1/plans/${plan}/standards/decide`;
      const old = await call(pool, userA, 'POST', url, { sha256: OLD_SHA, approve: true });
      expect([old.status, old.body.code]).toEqual([409, 'standards_changed']);
      const done = await call(pool, userA, 'POST', url, { sha256: sha, approve: true });
      expect(done.status).toBe(200);
      expect(done.body.standards.repo.state).toBe('applied');
      expect(done.body.needs).toBeNull();
      expect(done.body.standards.merged.rules.maxFileLines).toBe(800);
    }));

  it('rejects a pending repo document, and answers 404 for a plan that is not the caller', () =>
    planTx(async (c, pool) => {
      await call(pool, userA, 'PUT', ME_URL, { doc: USER_DOC });
      const repoKey = `git.example.org/${ulid()}`;
      const plan = await seedPlan(c, repoKey);
      const sha = await putRepoDoc(c, repoKey, LOOSER_DOC);
      const url = `/v1/plans/${plan}/standards/decide`;
      const foreign = await call(pool, userB, 'POST', url, { sha256: sha, approve: true });
      expect([foreign.status, foreign.body.code]).toEqual([404, 'plan_not_found']);
      const done = await call(pool, userA, 'POST', url, { sha256: sha, approve: false });
      expect(done.body.standards.repo.state).toBe('rejected');
      expect(done.body.needs).toBeNull();
      expect(done.body.standards.merged.rules.maxFileLines).toBe(400);
    }));
});
