/**
 * GET/PUT /v1/agents/{id}/budget over real Postgres RLS (pool = a test role inheriting
 * platform_api_budgets and platform_api_reader, like the deployed service role): spent amounts
 * match the fixture events across midnight and month end in Europe/Berlin, cost_complete,
 * optimistic versioning, validation and isolation between users.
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
  let agentX = '';
  let agentZ = '';
  let agentW = '';
  let agentB = '';
  let agentE = '';
  let owner = new Map<string, string>();
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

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
    user: 'a' | 'b',
    body?: unknown,
  ): Promise<Response> =>
    fetch(`${base}/v1/agents/${agent}/budget`, {
      method,
      headers: { authorization: `Bearer good-${user}`, 'content-type': 'application/json' },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
  const get = async (agent: string, user: 'a' | 'b' = 'a'): Promise<AgentBudget> => {
    const res = await call('GET', agent, user);
    expect(res.status).toBe(HTTP_OK);
    return AgentBudget.parse(await res.json());
  };
  const put = (agent: string, body: unknown, user: 'a' | 'b' = 'a'): Promise<Response> =>
    call('PUT', agent, user, body);
  const stored = async (agent: string): Promise<unknown[]> =>
    (await admin.query('SELECT * FROM runtime.agent_budget WHERE agent_id = $1', [agent])).rows;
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
    ]);
    const getAgent = (req: { userId: string; agentId: string }): Promise<unknown> =>
      owner.get(req.agentId) === req.userId
        ? Promise.resolve({})
        : Promise.reject(new ConnectError('agent not found', Code.NotFound));
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: userA, b: userB }, userA),
        agents: { listAgents: () => Promise.resolve({}), getAgent } as unknown as Client<
          typeof Agents
        >,
        pool: api,
        webOrigin: 'https://app.example',
        now: () => NOW,
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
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
    await server.close();
    await Promise.all([admin.end(), api.end()]);
  });

  it('reads an agent that never saved a budget as unlimited, UTC, version 0', async () => {
    expect(await get(agentX)).toEqual({
      daily_usd_micros: null,
      monthly_usd_micros: null,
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
});
