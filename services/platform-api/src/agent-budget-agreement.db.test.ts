/**
 * The Agent Worker's budget enforcement and `GET /v1/agents/{id}/budget` must agree on spend. Both
 * run `usage.agent_period_spend`; this seeds the SAME step.model_call events and compares the
 * function as called by the worker (a test role inheriting agent_worker_writer) with the API
 * (a test role inheriting platform_api_budgets + platform_api_reader) under a fixed injected
 * clock, across timezones, a DST change and month boundaries. It also checks that the worker role
 * sees nothing of other users or of other event types.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it. event_log.event is
 * append-only, so the fixtures (unique ids per run) are never cleaned up.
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
const API_ROLE = 'platform_api_agreement_test';
const WORKER_ROLE = 'agent_worker_agreement_test';

const createRoleSql = (role: string, parents: string): string => `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} NOLOGIN IN ROLE ${parents};
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${role} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, $3, $4, $5, $6, 'agent-worker', 'untrusted')`;
/** The worker's budget query path: the shared function, one period at a time. */
const WORKER_SQL = `SELECT spent::text, estimated::text, complete
  FROM usage.agent_period_spend($1, $2, $3, $4)`;

const priced = (cost: number): Record<string, unknown> => ({
  model: 'm',
  inputTokens: 1,
  outputTokens: 1,
  costUsdMicros: cost,
  pricingKnown: true,
});
const unpriced = (): Record<string, unknown> => ({ ...priced(0), pricingKnown: false });
const estimated = (cost: number): Record<string, unknown> => ({
  ...priced(cost),
  pricingKnown: false,
  costEstimated: true,
});

interface Expected {
  today: number;
  month: number;
  estimatedToday: number;
  estimatedMonth: number;
  complete: boolean;
}
interface Scenario {
  name: string;
  timezone: string;
  /** The injected clock. */
  now: string;
  events: [at: string, payload: Record<string, unknown>][];
  expected: Expected;
}

const COMPLETE = { estimatedToday: 0, estimatedMonth: 0, complete: true };

const SCENARIOS: Scenario[] = [
  {
    name: 'UTC day and month edges',
    timezone: 'UTC',
    now: '2026-06-15T10:00:00Z',
    events: [
      ['2026-05-31T23:59:00Z', priced(1000)],
      ['2026-06-01T00:00:00Z', priced(10)],
      ['2026-06-14T23:59:00Z', priced(20)],
      ['2026-06-15T00:00:00Z', priced(30)],
      ['2026-06-15T09:00:00Z', priced(40)],
    ],
    expected: { today: 70, month: 100, ...COMPLETE },
  },
  {
    // CEST (UTC+2) ends 2026-10-25 03:00 local; local midnight of the 25th is 22:00Z on the 24th.
    name: 'Europe/Berlin across the 2026-10-25 DST end (23:30 and 00:30 local)',
    timezone: 'Europe/Berlin',
    now: '2026-10-25T12:00:00Z',
    events: [
      ['2026-09-30T21:59:00Z', priced(1600)],
      ['2026-09-30T22:30:00Z', priced(800)],
      ['2026-10-24T21:30:00Z', priced(100)],
      ['2026-10-24T22:30:00Z', priced(200)],
      ['2026-10-25T10:00:00Z', priced(400)],
    ],
    expected: { today: 600, month: 1500, ...COMPLETE },
  },
  {
    // PDT is UTC-7: June starts 06-01T07:00Z, the 30th starts 06-30T07:00Z; 05:00Z is still June.
    name: 'America/Los_Angeles on the last evening of the month',
    timezone: 'America/Los_Angeles',
    now: '2026-07-01T05:00:00Z',
    events: [
      ['2026-06-01T06:59:00Z', priced(1000)],
      ['2026-06-01T07:00:00Z', priced(10)],
      ['2026-06-30T06:59:00Z', priced(40)],
      ['2026-06-30T07:00:00Z', priced(80)],
      ['2026-07-01T04:30:00Z', priced(160)],
    ],
    expected: { today: 240, month: 290, ...COMPLETE },
  },
  {
    // UTC+14: local March starts 02-28T10:00Z, the 15th starts 03-14T10:00Z.
    name: 'Pacific/Kiritimati (UTC+14)',
    timezone: 'Pacific/Kiritimati',
    now: '2026-03-15T09:00:00Z',
    events: [
      ['2026-02-28T09:59:00Z', priced(1000)],
      ['2026-02-28T10:00:00Z', priced(5)],
      ['2026-03-14T09:59:00Z', priced(11)],
      ['2026-03-14T10:00:00Z', priced(13)],
      ['2026-03-15T08:00:00Z', priced(17)],
    ],
    expected: { today: 30, month: 46, ...COMPLETE },
  },
  {
    name: 'an unpriced call makes both sums floors',
    timezone: 'UTC',
    now: '2026-06-15T10:00:00Z',
    events: [
      ['2026-06-15T08:00:00Z', priced(100)],
      ['2026-06-15T09:00:00Z', unpriced()],
    ],
    expected: { today: 100, month: 100, estimatedToday: 0, estimatedMonth: 0, complete: false },
  },
  {
    name: 'an estimated call counts toward spend and makes it incomplete',
    timezone: 'UTC',
    now: '2026-06-15T10:00:00Z',
    events: [
      ['2026-06-15T08:00:00Z', priced(100)],
      ['2026-06-15T09:00:00Z', estimated(50)],
    ],
    expected: { today: 150, month: 150, estimatedToday: 50, estimatedMonth: 50, complete: false },
  },
];

describe.skipIf(databaseUrl === undefined)(
  'worker and budget API agree on spend (requires DATABASE_URL)',
  () => {
    const userA = ulid();
    const userB = ulid();
    let agentOther = '';
    let agentB = '';
    let owner = new Map<string, string>();
    let admin: pg.Pool;
    let api: pg.Pool;
    let worker: pg.Pool;
    let server: HttpServer;
    let base = '';
    let clock = 0;
    const agents = new Map<string, string>();

    const seed = async (
      user: string,
      agent: string,
      at: string,
      payload: Record<string, unknown>,
      type = 'step.model_call',
    ): Promise<void> => {
      await withUserContext(admin, user, (c) =>
        c.query(INSERT_EVENT, [ulid(), agent, type, JSON.stringify(payload), at, user]),
      );
    };
    const newAgent = async (user: string): Promise<string> => {
      const id = ulid();
      await withUserContext(admin, user, (c) =>
        c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
          id,
          user,
        ]),
      );
      owner.set(id, user);
      return id;
    };
    const call = (method: string, agent: string, body?: unknown): Promise<Response> =>
      fetch(`${base}/v1/agents/${agent}/budget`, {
        method,
        headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const apiBudget = async (agent: string): Promise<AgentBudget> => {
      const res = await call('GET', agent);
      expect(res.status).toBe(HTTP_OK);
      return AgentBudget.parse(await res.json());
    };
    const workerSpend = async (
      user: string,
      agent: string,
      period: 'day' | 'month',
      timezone: string,
      at: string,
    ): Promise<{ spent: number; estimated: number; complete: boolean }> => {
      const res = await withUserContext(worker, user, (c) =>
        c.query<{ spent: string; estimated: string; complete: boolean }>(WORKER_SQL, [
          agent,
          period,
          timezone,
          new Date(at),
        ]),
      );
      const row = res.rows[0] as { spent: string; estimated: string; complete: boolean };
      return { spent: Number(row.spent), estimated: Number(row.estimated), complete: row.complete };
    };

    beforeAll(async () => {
      await migrate(databaseUrl ?? '');
      admin = createPool(databaseUrl ?? '');
      await admin.query(createRoleSql(API_ROLE, 'platform_api_budgets, platform_api_reader'));
      await admin.query(createRoleSql(WORKER_ROLE, 'agent_worker_writer'));
      api = createPool(databaseUrl ?? '');
      api.on('connect', (c) => void c.query(`SET ROLE ${API_ROLE}`));
      worker = createPool(databaseUrl ?? '');
      worker.on('connect', (c) => void c.query(`SET ROLE ${WORKER_ROLE}`));
      const pairA = await insertAgentPair(admin, userA);
      const pairB = await insertAgentPair(admin, userB);
      agentOther = pairA.senderAgentId;
      agentB = pairB.senderAgentId;
      owner = new Map([
        [agentOther, userA],
        [agentB, userB],
      ]);
      for (const s of SCENARIOS) {
        const agent = await newAgent(userA);
        agents.set(s.name, agent);
        for (const [at, payload] of s.events) await seed(userA, agent, at, payload);
      }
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
          now: () => clock,
        }),
      });
      base = `http://127.0.0.1:${server.port}`;
    });

    afterAll(async () => {
      await server.close();
      await Promise.all([admin.end(), api.end(), worker.end()]);
    });

    it.each(SCENARIOS.map((s) => [s.name, s] as const))('agree on %s', async (_name, s) => {
      const agent = agents.get(s.name) as string;
      clock = Date.parse(s.now);
      const saved = await call('PUT', agent, {
        daily_usd_micros: null,
        monthly_usd_micros: null,
        timezone: s.timezone,
        expected_version: 0,
      });
      expect(saved.status).toBe(HTTP_OK);

      const day = await workerSpend(userA, agent, 'day', s.timezone, s.now);
      const month = await workerSpend(userA, agent, 'month', s.timezone, s.now);
      expect(day).toMatchObject({
        spent: s.expected.today,
        estimated: s.expected.estimatedToday,
      });
      expect(month).toMatchObject({
        spent: s.expected.month,
        estimated: s.expected.estimatedMonth,
      });

      const budget = await apiBudget(agent);
      expect(budget).toMatchObject({
        timezone: s.timezone,
        spent_today_usd_micros: day.spent,
        spent_month_usd_micros: month.spent,
        estimated_today_usd_micros: day.estimated,
        estimated_month_usd_micros: month.estimated,
        cost_complete: s.expected.complete,
      });
      // Unpriced or estimated calls (all in the day here) make both queries incomplete.
      expect(day.complete && month.complete).toBe(s.expected.complete);
      if (!s.expected.complete) expect([day.complete, month.complete]).toEqual([false, false]);
    });

    it('rejects a period other than day or month', async () => {
      const agent = agents.get(SCENARIOS[0]?.name ?? '') as string;
      await expect(
        withUserContext(worker, userA, (c) =>
          c.query(WORKER_SQL, [agent, 'year', 'UTC', new Date(clock)]),
        ),
      ).rejects.toThrow(/invalid period/);
    });

    describe('row-level security of the worker role', () => {
      const agentOwn = (): string => agents.get(SCENARIOS[0]?.name ?? '') as string;

      it("sees none of another user's events, directly or through the function", async () => {
        await seed(userB, agentB, '2026-06-15T08:00:00Z', priced(9));
        const direct = await withUserContext(worker, userA, (c) =>
          c.query('SELECT count(*)::int AS n FROM event_log.event WHERE user_id = $1', [userB]),
        );
        expect(direct.rows[0]).toEqual({ n: 0 });
        const byAgent = await withUserContext(worker, userA, (c) =>
          c.query('SELECT count(*)::int AS n FROM event_log.event WHERE agent_id = $1', [agentB]),
        );
        expect(byAgent.rows[0]).toEqual({ n: 0 });
        expect(await workerSpend(userA, agentB, 'month', 'UTC', '2026-06-15T10:00:00Z')).toEqual({
          spent: 0,
          estimated: 0,
          complete: true,
        });
        // The same event is visible to its own user: the zero above is isolation, not emptiness.
        expect(await workerSpend(userB, agentB, 'month', 'UTC', '2026-06-15T10:00:00Z')).toEqual({
          spent: 9,
          estimated: 0,
          complete: true,
        });
      });

      it('sees no event of another type, only step.model_call', async () => {
        await seed(userA, agentOwn(), '2026-06-15T08:30:00Z', { text: 'x' }, 'agent.message');
        const types = await withUserContext(worker, userA, (c) =>
          c.query<{ type: string }>('SELECT DISTINCT type FROM event_log.event'),
        );
        expect(types.rows.map((r) => r.type)).toEqual(['step.model_call']);
        const other = await withUserContext(worker, userA, (c) =>
          c.query("SELECT count(*)::int AS n FROM event_log.event WHERE type <> 'step.model_call'"),
        );
        expect(other.rows[0]).toEqual({ n: 0 });
        // Confirm the event exists for a role without the worker's type restriction.
        const all = await withUserContext(admin, userA, (c) =>
          c.query(
            "SELECT count(*)::int AS n FROM event_log.event WHERE type = 'agent.message' AND agent_id = $1",
            [agentOwn()],
          ),
        );
        expect(all.rows[0]).toEqual({ n: 1 });
      });
    });
  },
);
