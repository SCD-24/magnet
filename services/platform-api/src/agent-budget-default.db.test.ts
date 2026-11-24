/**
 * GET/PUT/DELETE /v1/me/agent-budget-default over real Postgres RLS (pool = a test role inheriting
 * platform_api_budgets, like the deployed service role): the caller's default is stored and read
 * back with the deployment default, under optimistic versioning, is cleared by DELETE, and is
 * never visible to or writable for another user.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { AgentBudgetDefault } from '@magnet/api-contract';
import { createPool, migrate, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const TEST_ROLE = 'platform_api_budget_default_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_budgets;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
/** The deployment default this server is configured with. */
const DEPLOYMENT = { daily_usd_micros: 7_000_000, monthly_usd_micros: null };

describe.skipIf(databaseUrl === undefined)('agent budget default (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const call = (method: string, user: 'a' | 'b', body?: unknown): Promise<Response> =>
    fetch(`${base}/v1/me/agent-budget-default`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const get = async (user: 'a' | 'b'): Promise<AgentBudgetDefault> => {
    const res = await call('GET', user);
    expect(res.status).toBe(HTTP_OK);
    return AgentBudgetDefault.parse(await res.json());
  };
  const body = (daily: number | null, monthly: number | null, expected_version: number) => ({
    daily_usd_micros: daily,
    monthly_usd_micros: monthly,
    expected_version,
  });
  const stored = (user: string): Promise<unknown[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query(
        'SELECT daily_usd_micros::int AS daily, version FROM runtime.agent_budget_default',
      );
      return res.rows;
    });
  const unsaved = {
    daily_usd_micros: null,
    monthly_usd_micros: null,
    version: 0,
    saved: false,
    deployment: DEPLOYMENT,
  };

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: userA, b: userB }, userA),
        agents: stubAgents(() => ({})),
        pool: api,
        webOrigin: 'https://app.example',
        deploymentBudget: DEPLOYMENT,
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
    await Promise.all([admin.end(), api.end()]);
  });

  it('reads a never-saved default as unsaved, version 0, with the deployment default', async () => {
    expect(await get('a')).toEqual(unsaved);
  });

  it('round-trips PUT under versioning, including a saved default with no limits', async () => {
    const res = await call('PUT', 'a', body(1_000_000, null, 0));
    expect(res.status).toBe(HTTP_OK);
    const saved = {
      daily_usd_micros: 1_000_000,
      monthly_usd_micros: null,
      version: 1,
      saved: true,
      deployment: DEPLOYMENT,
    };
    expect(AgentBudgetDefault.parse(await res.json())).toEqual(saved);
    expect(await get('a')).toEqual(saved);

    expect((await call('PUT', 'a', body(null, null, 1))).status).toBe(HTTP_OK);
    expect(await get('a')).toEqual({ ...saved, daily_usd_micros: null, version: 2 });
  });

  it('answers 409 version_conflict with the current default for a stale expected_version', async () => {
    for (const expected of [1, 0]) {
      const res = await call('PUT', 'a', body(5, 5, expected));
      expect(res.status).toBe(HTTP_CONFLICT);
      const out = (await res.json()) as { code: string; budget: AgentBudgetDefault };
      expect(out.code).toBe('version_conflict');
      expect(out.budget).toMatchObject({ version: 2, daily_usd_micros: null, saved: true });
    }
    expect(await stored(userA)).toEqual([{ daily: null, version: 2 }]);
  });

  it('answers 400 for bad values or a bad body and 413 for an oversized one', async () => {
    const bad: unknown[] = [
      body(0, null, 0),
      body(null, -5, 0),
      body(1.5, null, 0),
      body(null, null, -1),
      { daily_usd_micros: 1, monthly_usd_micros: null },
      { ...body(null, null, 0), timezone: 'UTC' },
      '{not json',
    ];
    for (const b of bad) expect((await call('PUT', 'b', b)).status).toBe(HTTP_BAD_REQUEST);
    const big = await call('PUT', 'b', { ...body(null, null, 0), pad: 'x'.repeat(2048) });
    expect(big.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await stored(userB)).toEqual([]);
  });

  it("keeps each user's default to themselves", async () => {
    expect(await get('b')).toEqual(unsaved);
    // B's version-0 save creates B's own row; it neither conflicts with nor changes A's.
    expect((await call('PUT', 'b', body(9, null, 0))).status).toBe(HTTP_OK);
    expect(await get('b')).toMatchObject({ daily_usd_micros: 9, version: 1 });
    expect((await call('DELETE', 'b')).status).toBe(HTTP_NO_CONTENT);
    expect(await stored(userA)).toEqual([{ daily: null, version: 2 }]);
    expect(await get('a')).toMatchObject({ saved: true, version: 2 });
  });

  it('DELETE clears the default so the deployment default applies, and repeats as 204', async () => {
    const res = await call('DELETE', 'a');
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(await res.text()).toBe('');
    expect(await get('a')).toEqual(unsaved);
    expect(await stored(userA)).toEqual([]);
    expect((await call('DELETE', 'a')).status).toBe(HTTP_NO_CONTENT);
    expect((await call('PUT', 'a', body(2, null, 0))).status).toBe(HTTP_OK);
    expect(await get('a')).toMatchObject({ daily_usd_micros: 2, version: 1, saved: true });
  });

  it('answers 404 for another method', async () => {
    expect((await call('POST', 'a', body(1, 1, 0))).status).toBe(HTTP_NOT_FOUND);
  });
});
