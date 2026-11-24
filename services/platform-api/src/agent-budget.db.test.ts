/**
 * GET/PUT/DELETE /v1/agents/{id}/budget over real Postgres RLS (pool = a test role inheriting
 * platform_api_budgets and platform_api_reader, like the deployed service role): spent amounts
 * match the fixture events across midnight and month end in Europe/Berlin, cost_complete,
 * optimistic versioning, the source of the limits in force (agent, user default, deployment
 * default, none), DELETE back to the default, validation and isolation between users.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it. event_log.event is append-only, so the fixtures (unique ids per run) are
 * never cleaned up.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AgentBudget } from '@magnet/api-contract';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const TEST_ROLE = 'platform_api_budgets_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_budgets, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, 'step.model_call', $3, $4, $5, 'agent-worker', 'untrusted')`;

/** 12:00 in Europe/Berlin (UTC+2) on 2025-06-15. */
const NOW = Date.parse('2025-06-15T10:00:00Z');
const BERLIN = 'Europe/Berlin';
/** The built-in deployment default (10 / 100 USD) a server without `deploymentBudget` applies. */
const BUILT_IN = { daily_usd_micros: 10_000_000, monthly_usd_micros: 100_000_000 };
const UNLIMITED = { daily_usd_micros: null, monthly_usd_micros: null };
const UPSERT_DEFAULT = `INSERT INTO runtime.agent_budget_default (user_id, daily_usd_micros, monthly_usd_micros)
  VALUES ($1, $2, $3) ON CONFLICT (user_id)
  DO UPDATE SET daily_usd_micros = $2, monthly_usd_micros = $3, version = agent_budget_default.version + 1`;

const priced = (cost: number): Record<string, unknown> => ({
  model: 'm',
  inputTokens: 1,
  outputTokens: 1,
  costUsdMicros: cost,
  pricingKnown: true,
});

describe.skipIf(databaseUrl === undefined)('agent budget API (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const userC = ulid();
  let agentX = '';
  let agentZ = '';
  let agentW = '';
  let agentB = '';
  let agentE = '';
  let agentC = '';
  let owner = new Map<string, string>();
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;
  /** A server whose deployment default has no limit. */
  let serverOff: HttpServer;
  let baseOff: string;

  const seed = async (
    user: string,
    agent: string,
    at: string,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    await withUserContext(admin, user, (c) =>
      c.query(INSERT_EVENT, [ulid(), agent, JSON.stringify(payload), at, user]),
    );
  };
  const call = (
    method: string,
    agent: string,
    user: 'a' | 'b' | 'c',
    body?: unknown,
    at = base,
  ): Promise<Response> =>
    fetch(`${at}/v1/agents/${agent}/budget`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const get = async (
    agent: string,
    user: 'a' | 'b' | 'c' = 'a',
    at = base,
  ): Promise<AgentBudget> => {
    const res = await call('GET', agent, user, undefined, at);
    expect(res.status).toBe(HTTP_OK);
    return AgentBudget.parse(await res.json());
  };
  const put = (agent: string, body: unknown, user: 'a' | 'b' | 'c' = 'a'): Promise<Response> =>
    call('PUT', agent, user, body);
  const setUserDefault = (user: string, daily: number | null, monthly: number | null) =>
    withUserContext(admin, user, (c) => c.query(UPSERT_DEFAULT, [user, daily, monthly]));
  // Read as the agent's owner: row-level security hides every row outside a user context.
  const stored = (agent: string): Promise<unknown[]> =>
    withUserContext(admin, owner.get(agent) ?? '', async (c) => {
      const res = await c.query('SELECT * FROM runtime.agent_budget WHERE agent_id = $1', [agent]);
      return res.rows;
    });
  const limits = (
    daily: number | null,
    monthly: number | null,
    timezone: string,
    expected_version: number,
  ): Record<string, unknown> => ({
    daily_usd_micros: daily,
    monthly_usd_micros: monthly,
    timezone,
    expected_version,
  });

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    const pairA = await insertAgentPair(admin, userA);
    const pairB = await insertAgentPair(admin, userB);
    agentX = pairA.senderAgentId;
    agentZ = pairA.recipientAgentId;
    agentB = pairB.senderAgentId;
    agentW = ulid();
    agentE = ulid();
    agentC = (await insertAgentPair(admin, userC)).senderAgentId;
    for (const id of [agentW, agentE]) {
      await withUserContext(admin, userA, (c) =>
        c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
          id,
          userA,
        ]),
      );
    }
    owner = new Map([
      [agentE, userA],
      [agentX, userA],
      [agentZ, userA],
      [agentW, userA],
      [agentB, userB],
      [agentC, userC],
    ]);
    const getAgent = (req: { userId: string; agentId: string }): Promise<unknown> =>
      owner.get(req.agentId) === req.userId
        ? Promise.resolve({})
        : Promise.reject(new ConnectError('agent not found', Code.NotFound));
    const start = (deploymentBudget?: typeof UNLIMITED): Promise<HttpServer> =>
      startHttpServer({
        service: 'platform-api',
        port: 0,
        host: '127.0.0.1',
        logger: createLogger('test', 'silent'),
        handler: createRoutes({
          verifier: stubVerifier,
          userDirectory: stubDirectory({ a: userA, b: userB, c: userC }, userA),
          agents: { listAgents: () => Promise.resolve({}), getAgent } as unknown as Client<
            typeof Agents
          >,
          pool: api,
          webOrigin: 'https://app.example',
          now: () => NOW,
          ...(deploymentBudget === undefined ? {} : { deploymentBudget }),
        }),
      });
    server = await start();
    base = `http://127.0.0.1:${server.port}`;
    serverOff = await start(UNLIMITED);
    baseOff = `http://127.0.0.1:${serverOff.port}`;
    // Berlin: 23:30 on the 14th (yesterday), 00:30 and 10:00 on the 15th (today), 00:30 on the
    // 1st (this month); May 31st 23:59 is last month. In UTC the 00:30 events fall a day earlier.
    await seed(userA, agentX, '2025-05-31T21:59:00Z', priced(4000));
    await seed(userA, agentX, '2025-05-31T22:30:00Z', priced(1000));
    await seed(userA, agentX, '2025-06-14T21:30:00Z', priced(200));
    await seed(userA, agentX, '2025-06-14T22:30:00Z', priced(300));
    await seed(userA, agentX, '2025-06-15T08:00:00Z', priced(500));
    await seed(userA, agentZ, '2025-06-15T08:00:00Z', priced(700));
    await seed(userA, agentZ, '2025-06-15T09:00:00Z', {
      model: 'm',
      inputTokens: 1,
      outputTokens: 1,
      costUsdMicros: 0,
      pricingKnown: false,
    });
    await seed(userB, agentB, '2025-06-15T08:00:00Z', priced(9));
    // A priced call plus a conservatively estimated one (pricingKnown false, costEstimated true).
    await seed(userA, agentE, '2025-06-15T08:00:00Z', priced(500));
    await seed(userA, agentE, '2025-06-15T09:00:00Z', {
      ...priced(150),
      pricingKnown: false,
      costEstimated: true,
    });
  });

  afterAll(async () => {
    await Promise.all([server.close(), serverOff.close()]);
    await Promise.all([admin.end(), api.end()]);
  });

  it('reads an agent that never saved a budget as null limits, UTC, version 0, under the deployment default', async () => {
    expect(await get(agentX)).toEqual({
      daily_usd_micros: null,
      monthly_usd_micros: null,
      source: 'deployment_default',
      effective: BUILT_IN,
      timezone: 'UTC',
      version: 0,
      spent_today_usd_micros: 500,
      spent_month_usd_micros: 1000,
      estimated_today_usd_micros: 0,
      estimated_month_usd_micros: 0,
      cost_complete: true,
    });
    expect(await get(agentW)).toMatchObject({ spent_today_usd_micros: 0, cost_complete: true });
  });

  it('round-trips a PUT with versioning and sums spend in the budget timezone', async () => {
    const res = await put(agentX, limits(1_000_000, 30_000_000, BERLIN, 0));
    expect(res.status).toBe(HTTP_OK);
    const saved = AgentBudget.parse(await res.json());
    expect(saved).toEqual({
      daily_usd_micros: 1_000_000,
      monthly_usd_micros: 30_000_000,
      source: 'agent',
      effective: { daily_usd_micros: 1_000_000, monthly_usd_micros: 30_000_000 },
      timezone: BERLIN,
      version: 1,
      spent_today_usd_micros: 800,
      spent_month_usd_micros: 2000,
      estimated_today_usd_micros: 0,
      estimated_month_usd_micros: 0,
      cost_complete: true,
    });
    expect(await get(agentX)).toEqual(saved);

    const next = await put(agentX, limits(null, 5_000_000, 'UTC', 1));
    expect(next.status).toBe(HTTP_OK);
    expect(await get(agentX)).toMatchObject({
      daily_usd_micros: null,
      monthly_usd_micros: 5_000_000,
      source: 'agent',
      effective: { daily_usd_micros: null, monthly_usd_micros: 5_000_000 },
      timezone: 'UTC',
      version: 2,
      spent_today_usd_micros: 500,
      spent_month_usd_micros: 1000,
    });
  });

  it('answers 409 with the current budget for a stale expected_version', async () => {
    const stale = await put(agentX, limits(1, 1, BERLIN, 1));
    expect(stale.status).toBe(HTTP_CONFLICT);
    const body = (await stale.json()) as { code: string; budget: AgentBudget };
    expect(body.code).toBe('version_conflict');
    expect(body.budget).toMatchObject({ version: 2, monthly_usd_micros: 5_000_000 });
    const again = await put(agentX, limits(1, 1, BERLIN, 0));
    expect(again.status).toBe(HTTP_CONFLICT);
    expect(await get(agentX)).toMatchObject({ version: 2, daily_usd_micros: null });
  });

  it('reports cost_complete false when a call had unknown pricing', async () => {
    expect(await get(agentZ)).toMatchObject({
      spent_today_usd_micros: 700,
      spent_month_usd_micros: 700,
      cost_complete: false,
    });
  });

  it('counts estimated calls in spend, reports them separately and marks cost incomplete', async () => {
    expect(await get(agentE)).toMatchObject({
      spent_today_usd_micros: 650,
      spent_month_usd_micros: 650,
      estimated_today_usd_micros: 150,
      estimated_month_usd_micros: 150,
      cost_complete: false,
    });
  });

  it('answers 400 for bad values, an unknown zone, a bad body or a bad id', async () => {
    const bad: unknown[] = [
      limits(0, null, 'UTC', 0),
      limits(null, -5, 'UTC', 0),
      limits(1.5, null, 'UTC', 0),
      limits(null, null, 'Mars/Base', 0),
      limits(null, null, 'UTC', -1),
      { daily_usd_micros: 1 },
      { ...limits(null, null, 'UTC', 0), extra: true },
      '{not json',
    ];
    for (const body of bad) {
      expect((await put(agentW, body)).status).toBe(HTTP_BAD_REQUEST);
    }
    expect(await stored(agentW)).toEqual([]);
    expect((await call('GET', 'not-an-id', 'a')).status).toBe(HTTP_BAD_REQUEST);
  });

  it('answers 413 payload_too_large for an oversized body', async () => {
    const res = await put(agentW, { ...limits(null, null, 'UTC', 0), pad: 'x'.repeat(2048) });
    expect(res.status).toBe(HTTP_PAYLOAD_TOO_LARGE);
    expect(await res.json()).toMatchObject({ code: 'payload_too_large' });
  });

  it("answers 404 for another user's agent and leaves its budget alone", async () => {
    expect((await call('GET', agentX, 'b')).status).toBe(HTTP_NOT_FOUND);
    const res = await put(agentX, limits(1, 1, 'UTC', 2), 'b');
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect((await put(agentB, limits(1, 1, 'UTC', 0))).status).toBe(HTTP_NOT_FOUND);
    expect(await get(agentX)).toMatchObject({ version: 2, monthly_usd_micros: 5_000_000 });
    expect(await stored(agentB)).toEqual([]);
    expect((await put(agentB, limits(7, null, 'UTC', 0), 'b')).status).toBe(HTTP_OK);
    expect(await get(agentB, 'b')).toMatchObject({
      daily_usd_micros: 7,
      spent_today_usd_micros: 9,
    });
  });

  it('resolves the limits in force: agent, else user default, else deployment default, else none', async () => {
    const inForce = async (at = base) => {
      const b = await get(agentC, 'c', at);
      return { source: b.source, effective: b.effective };
    };
    expect(await inForce()).toEqual({ source: 'deployment_default', effective: BUILT_IN });
    expect(await inForce(baseOff)).toEqual({ source: 'none', effective: UNLIMITED });

    await setUserDefault(userC, 3_000_000, null);
    const userDefault = { daily_usd_micros: 3_000_000, monthly_usd_micros: null };
    expect(await inForce()).toEqual({ source: 'user_default', effective: userDefault });
    expect(await inForce(baseOff)).toEqual({ source: 'user_default', effective: userDefault });
    // A saved default with both limits null is the user's choice of no limit, not the deployment's.
    await setUserDefault(userC, null, null);
    expect(await inForce()).toEqual({ source: 'user_default', effective: UNLIMITED });

    expect((await put(agentC, limits(5, null, 'UTC', 0), 'c')).status).toBe(HTTP_OK);
    expect(await get(agentC, 'c')).toMatchObject({
      daily_usd_micros: 5,
      source: 'agent',
      effective: { daily_usd_micros: 5, monthly_usd_micros: null },
      version: 1,
    });
  });

  it('DELETE removes the agent budget so its default applies again, and repeats as 204', async () => {
    await setUserDefault(userC, 4_000_000, 40_000_000);
    expect(await stored(agentC)).toHaveLength(1);
    const res = await call('DELETE', agentC, 'c');
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(await res.text()).toBe('');
    expect(await stored(agentC)).toEqual([]);
    expect(await get(agentC, 'c')).toMatchObject({
      daily_usd_micros: null,
      monthly_usd_micros: null,
      source: 'user_default',
      effective: { daily_usd_micros: 4_000_000, monthly_usd_micros: 40_000_000 },
      timezone: 'UTC',
      version: 0,
    });
    expect((await call('DELETE', agentC, 'c')).status).toBe(HTTP_NO_CONTENT);
    // Saved again from version 0 after the reset.
    expect((await put(agentC, limits(6, null, 'UTC', 0), 'c')).status).toBe(HTTP_OK);
  });

  it("answers DELETE 404 for another user's or an unknown agent and 400 for a bad id", async () => {
    expect((await call('DELETE', agentX, 'b')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', agentC, 'a')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', ulid(), 'a')).status).toBe(HTTP_NOT_FOUND);
    expect((await call('DELETE', 'not-an-id', 'a')).status).toBe(HTTP_BAD_REQUEST);
    expect(await stored(agentX)).toHaveLength(1);
    expect(await stored(agentC)).toHaveLength(1);
    expect(await get(agentX)).toMatchObject({ source: 'agent', version: 2 });
  });

  it("does not apply another user's default", async () => {
    expect(await get(agentW)).toMatchObject({ source: 'deployment_default', effective: BUILT_IN });
  });
});
