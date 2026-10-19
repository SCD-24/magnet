/**
 * GET /v1/agents/{id}/usage over real Postgres RLS: exact totals per model, cost_complete cases,
 * isolation across agents and users, the time window, and an EXPLAIN on 100k events showing the
 * event_agent_type_time_idx index is used.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. event_log.event is
 * append-only, so the fixtures (unique ids per run) are never cleaned up.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AgentUsage } from '@magnet/api-contract';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { USAGE_SQL, queryAgentUsage } from './agent-usage.js';
import { createRoutes } from './routes.js';
import { stubDirectory, stubVerifier } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const BULK_EVENTS = 100_000;
/** Seeding 100k rows plus ANALYZE takes ~5 s under a full suite, past Vitest's default. */
const BULK_TEST_TIMEOUT_MS = 60_000;
const NOISE_AGENTS = 50;
const TEST_ROLE = 'platform_api_usage_test';
/** Role for the API pool: inherits platform_api_reader, as the deployed service role does. */
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_reader;
  END IF;
END $$`;
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, 'step.model_call', $3, $4, $5, 'agent-worker', 'untrusted')`;
/** $1 user, $2 agent ids, $3 agent count, $4 row count; a quarter of the rows are not model calls. */
const INSERT_BULK = `INSERT INTO event_log.event
  (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  SELECT '01' || upper(substr(md5(random()::text || g::text), 1, 24)),
    ($2::text[])[1 + g % $3],
    CASE WHEN g % 4 = 0 THEN 'agent.reply' ELSE 'step.model_call' END,
    '{"model":"bulk","inputTokens":1,"outputTokens":1}'::jsonb,
    timestamptz '2025-03-15' + (g % 1000) * interval '1 minute',
    $1, 'agent-worker', 'untrusted'
  FROM generate_series(1, $4::int) g`;

const FROM = '2025-03-01T00:00:00.000Z';
const TO = '2025-03-31T00:00:00.000Z';
const WINDOW = `from=${FROM}&to=${TO}`;

interface Call {
  at: string;
  payload: Record<string, unknown>;
}
const MAIN = 'p-main';
const figures = (tokens: [number, number, number, number], cost: number) => ({
  ...{ inputTokens: tokens[0], outputTokens: tokens[1] },
  ...{ cacheReadTokens: tokens[2], cacheWriteTokens: tokens[3] },
  ...{ costUsdMicros: cost, pricingKnown: true },
});
/** A one-call step.model_call as the worker writes it now: top-level totals plus byModel. */
const priced = (
  model: string,
  at: string,
  tokens: [number, number, number, number],
  cost: number,
  provider = MAIN,
): Call => ({
  at,
  payload: {
    ...{ model, provider, calls: 1, ...figures(tokens, cost) },
    byModel: [{ provider, model, calls: 1, ...figures(tokens, cost) }],
  },
});
/** A priced call recorded before byModel existed: top-level fields only (counts as 1 call). */
const legacyPriced = (
  model: string,
  at: string,
  tokens: [number, number, number, number],
  cost: number,
  provider?: string,
): Call => ({
  at,
  payload: { model, ...(provider === undefined ? {} : { provider }), ...figures(tokens, cost) },
});
/** A step with several provider calls served by two providers (a failover), in one event. */
const failover = (at: string): Call => ({
  at,
  payload: {
    ...{ model: 'm-shared', provider: 'p-two', calls: 3, ...figures([30, 3, 0, 0], 300) },
    byModel: [
      { provider: 'p-one', model: 'm-shared', calls: 2, ...figures([20, 2, 0, 0], 200) },
      { provider: 'p-two', model: 'm-shared', calls: 1, ...figures([10, 1, 0, 0], 100) },
    ],
  },
});
/** A call recorded before cost reporting existed: no cost fields at all. */
const legacy = (model: string, at: string, input: number, output: number): Call => ({
  at,
  payload: { model, inputTokens: input, outputTokens: output },
});

describe.skipIf(databaseUrl === undefined)('agent usage API (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agentX = ulid();
  const agentY = ulid();
  const agentIdle = ulid();
  const agentB = ulid();
  const agentZ = ulid();
  const owner = new Map([
    [agentX, userA],
    [agentY, userA],
    [agentZ, userA],
    [agentIdle, userA],
    [agentB, userB],
  ]);
  let admin: pg.Pool;
  let api: pg.Pool;
  let server: HttpServer;
  let base: string;

  const seed = async (user: string, agent: string, calls: Call[]): Promise<void> => {
    for (const c of calls) {
      await withUserContext(admin, user, (cl) =>
        cl.query(INSERT_EVENT, [ulid(), agent, JSON.stringify(c.payload), c.at, user]),
      );
    }
  };
  const usage = (agent: string, user: 'a' | 'b', qs = WINDOW): Promise<Response> =>
    fetch(`${base}/v1/agents/${agent}/usage?${qs}`, {
      headers: { authorization: `Bearer good-${user}` },
    });
  const usageOf = async (agent: string, user: 'a' | 'b' = 'a'): Promise<AgentUsage> => {
    const res = await usage(agent, user);
    expect(res.status).toBe(HTTP_OK);
    return AgentUsage.parse(await res.json());
  };

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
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
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
    await seed(userA, agentX, [
      priced('m-alpha', '2025-03-05T10:00:00Z', [100, 10, 5, 1], 1500),
      priced('m-alpha', '2025-03-06T10:00:00Z', [200, 20, 0, 0], 2500),
      priced('m-beta', '2025-03-07T10:00:00Z', [50, 5, 0, 0], 700),
      // Outside the window: before from, and at the exclusive to.
      priced('m-alpha', '2025-02-28T23:59:59Z', [9999, 9999, 0, 0], 9999),
      priced('m-alpha', '2025-03-31T00:00:00Z', [9999, 9999, 0, 0], 9999),
    ]);
    await seed(userA, agentY, [
      priced('m-alpha', '2025-03-05T10:00:00Z', [10, 1, 0, 0], 100),
      legacy('m-beta', '2025-03-06T10:00:00Z', 20, 2),
    ]);
    await seed(userA, agentZ, [
      failover('2025-03-05T10:00:00Z'),
      priced('m-shared', '2025-03-06T10:00:00Z', [5, 1, 0, 0], 50, 'p-one'),
      legacyPriced('m-shared', '2025-03-07T10:00:00Z', [7, 1, 0, 0], 70, 'p-one'),
      legacyPriced('m-old', '2025-03-08T10:00:00Z', [3, 1, 0, 0], 30),
      legacy('m-old', '2025-03-09T10:00:00Z', 2, 1),
    ]);
    // Another tenant's events may carry agent X's id: they must never count for user A.
    await seed(userB, agentX, [
      priced('m-alpha', '2025-03-05T10:00:00Z', [7777, 7777, 0, 0], 7777),
    ]);
    await seed(userB, agentB, [priced('m-gamma', '2025-03-05T10:00:00Z', [1, 1, 0, 0], 1)]);
  });

  afterAll(async () => {
    await server?.close();
    await Promise.all([admin?.end(), api?.end()]);
  });

  it('sums three calls on agent X exactly, by model and in total, with complete cost', async () => {
    const body = await usageOf(agentX);
    expect(body).toMatchObject({ agent_id: agentX, from: FROM, to: TO });
    expect(body.by_model).toEqual([
      {
        ...{ provider: MAIN, model: 'm-alpha', calls: 2, input_tokens: 300, output_tokens: 30 },
        ...{ cache_read_tokens: 5, cache_write_tokens: 1, cost_usd_micros: 4000 },
        cost_complete: true,
      },
      {
        ...{ provider: MAIN, model: 'm-beta', calls: 1, input_tokens: 50, output_tokens: 5 },
        ...{ cache_read_tokens: 0, cache_write_tokens: 0, cost_usd_micros: 700 },
        cost_complete: true,
      },
    ]);
    expect(body.totals).toEqual({
      ...{ calls: 3, input_tokens: 350, output_tokens: 35 },
      ...{ cache_read_tokens: 5, cache_write_tokens: 1, cost_usd_micros: 4700 },
      cost_complete: true,
    });
  });

  it('sums two calls on agent Y and flags the unpriced one as an incomplete cost', async () => {
    const body = await usageOf(agentY);
    expect(
      body.by_model.map((m) => [m.provider, m.model, m.cost_usd_micros, m.cost_complete]),
    ).toEqual([
      ['', 'm-beta', 0, false],
      [MAIN, 'm-alpha', 100, true],
    ]);
    expect(body.totals).toMatchObject({
      ...{ calls: 2, input_tokens: 30, output_tokens: 3 },
      ...{ cost_usd_micros: 100, cost_complete: false },
    });
  });

  it('splits one model by provider, counts byModel calls and folds legacy rows in as 1 call', async () => {
    const body = await usageOf(agentZ);
    const rows = body.by_model.map((m) => [
      ...[m.provider, m.model, m.calls, m.input_tokens, m.cost_usd_micros, m.cost_complete],
    ]);
    expect(rows).toEqual([
      // Legacy rows without a provider group under the empty provider; one has no cost.
      ['', 'm-old', 2, 5, 30, false],
      // 2 failover calls + 1 byModel call + 1 legacy call with a provider.
      ['p-one', 'm-shared', 4, 32, 320, true],
      ['p-two', 'm-shared', 1, 10, 100, true],
    ]);
    expect(body.totals).toMatchObject({ calls: 7, input_tokens: 47, cost_usd_micros: 450 });
    expect(body.totals.cost_complete).toBe(false);
  });

  it('answers zero totals with complete cost for an agent with no calls', async () => {
    const body = await usageOf(agentIdle);
    expect(body.by_model).toEqual([]);
    expect(body.totals).toMatchObject({ calls: 0, cost_usd_micros: 0, cost_complete: true });
  });

  it('applies the window as [from, to): a narrower window drops calls', async () => {
    const res = await usage(agentX, 'a', 'from=2025-03-06T00:00:00Z&to=2025-03-07T00:00:00Z');
    const body = AgentUsage.parse(await res.json());
    expect(body.totals).toMatchObject({ calls: 1, input_tokens: 200, cost_usd_micros: 2500 });
  });

  it("answers 404 for another user's agent and for an unknown one, in both directions", async () => {
    expect((await usage(agentX, 'b')).status).toBe(HTTP_NOT_FOUND);
    expect((await usage(agentB, 'a')).status).toBe(HTTP_NOT_FOUND);
    expect((await usage(ulid(), 'a')).status).toBe(HTTP_NOT_FOUND);
  });

  it("never counts another tenant's events carrying the same agent id (RLS)", async () => {
    const range = { from: new Date(FROM), to: new Date(TO) };
    const asB = await queryAgentUsage(api, userB, agentX, range);
    expect(asB.totals).toMatchObject({ calls: 1, input_tokens: 7777 });
    const asA = await queryAgentUsage(api, userA, agentX, range);
    expect(asA.totals).toMatchObject({ calls: 3, input_tokens: 350 });
    // RLS alone hides the other tenant's agent, whatever the query filters on.
    const raw = await withUserContext(api, userA, (c) =>
      c.query('SELECT count(*)::int AS n FROM event_log.event WHERE agent_id = $1', [agentB]),
    );
    expect(raw.rows).toEqual([{ n: 0 }]);
  });

  it(
    'uses event_agent_type_time_idx on 100k events',
    async () => {
      const bulkUser = ulid();
      const noise = Array.from({ length: NOISE_AGENTS }, () => ulid());
      await withUserContext(admin, bulkUser, (c) =>
        c.query(INSERT_BULK, [bulkUser, noise, NOISE_AGENTS, BULK_EVENTS]),
      );
      await admin.query('ANALYZE event_log.event');
      const target = noise[0] ?? '';
      const sql = `EXPLAIN (FORMAT JSON) ${USAGE_SQL}`;
      const plan = await withUserContext(api, bulkUser, async (c) => {
        // The test asserts the index is usable for this query shape; other files' concurrent
        // inserts make the planner's cost estimates race, so forbid the sequential scan.
        await c.query('SET LOCAL enable_seqscan = off');
        return c.query<{ 'QUERY PLAN': unknown }>(sql, [
          bulkUser,
          target,
          new Date(FROM),
          new Date(TO),
        ]);
      });
      const text = JSON.stringify(plan.rows[0]?.['QUERY PLAN']);
      expect(text).toContain('event_agent_type_time_idx');
      expect(text).not.toContain('Seq Scan');
      const counted = await queryAgentUsage(api, bulkUser, target, {
        from: new Date(FROM),
        to: new Date(TO),
      });
      expect(counted.totals.calls).toBeGreaterThan(0);
    },
    BULK_TEST_TIMEOUT_MS,
  );
});
