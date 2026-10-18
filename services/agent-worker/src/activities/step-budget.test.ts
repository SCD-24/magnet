/**
 * Budget enforcement in runAgentStep over real Postgres RLS (pool = a test role inheriting
 * agent_worker_writer, like the deployed worker role) with a fake model gateway.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it. event_log.event is append-only, so fixtures (unique ids per run) are
 * never cleaned up.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_BUDGET_EXCEEDED, createActivities } from './index.js';
import type { GenerateRequest } from './index.js';
import { base, textRes } from './step-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'agent_worker_budget_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE agent_worker_writer;
    -- Keep SET but not INHERIT: the login must not inherit the worker role's restrictive policies.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, $3, $4, $5, $6, 'agent-worker', 'untrusted')`;
const INSERT_BUDGET = `INSERT INTO runtime.agent_budget
  (user_id, agent_id, daily_usd_micros, monthly_usd_micros, timezone)
  VALUES ($1, $2, $3, $4, $5)`;
/** Start of the budget day / month (in zone $1) as an ISO string. */
const PERIOD_STARTS = `SELECT
  (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS day_start,
  (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1) AS month_start`;

const BERLIN = 'Europe/Berlin';
const ONE_DOLLAR = 1_000_000;
const MINUTE_MS = 60_000;

describe.skipIf(databaseUrl === undefined)(
  'agent budget enforcement (requires DATABASE_URL)',
  () => {
    let admin: pg.Pool;
    let worker: pg.Pool;
    let gatewayCalls: GenerateRequest[] = [];

    const acts = () =>
      createActivities({
        model: {
          generate: (req) => {
            gatewayCalls.push(req);
            return Promise.resolve(textRes('ok'));
          },
        },
        pool: worker,
      });

    /** A fresh user and agent, optionally with a budget row. */
    const fixture = async (budget?: {
      daily: number | null;
      monthly: number | null;
      timezone: string;
    }): Promise<RunAgentStepInput> => {
      const userId = ulid();
      const agentId = ulid();
      await withUserContext(admin, userId, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          userId,
          userId,
        ]);
        await c.query(
          "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')",
          [agentId, userId],
        );
        if (budget !== undefined) {
          const { daily, monthly, timezone } = budget;
          await c.query(INSERT_BUDGET, [userId, agentId, daily, monthly, timezone]);
        }
      });
      gatewayCalls = [];
      return { ...base, userId, agentId, taskId: ulid(), threadId: ulid() };
    };
    const spend = (
      input: RunAgentStepInput,
      at: Date,
      payload: Record<string, unknown>,
      type = 'step.model_call',
    ) =>
      withUserContext(admin, input.userId, (c) =>
        c.query(INSERT_EVENT, [
          ulid(),
          input.agentId,
          type,
          JSON.stringify(payload),
          at,
          input.userId,
        ]),
      );
    const priced = (cost: number) => ({ model: 'm', costUsdMicros: cost, pricingKnown: true });
    const starts = async (timezone: string): Promise<{ day: Date; month: Date }> => {
      const row = (
        await admin.query<{ day_start: Date; month_start: Date }>(PERIOD_STARTS, [timezone])
      ).rows[0];
      return { day: row?.day_start ?? new Date(0), month: row?.month_start ?? new Date(0) };
    };
    const after = (d: Date, minutes: number): Date => new Date(d.getTime() + minutes * MINUTE_MS);

    const failureOf = async (input: RunAgentStepInput): Promise<ApplicationFailure> => {
      const err: unknown = await acts()
        .runAgentStep(input)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ApplicationFailure);
      return err as ApplicationFailure;
    };

    beforeAll(async () => {
      await migrate(databaseUrl ?? '');
      admin = createPool(databaseUrl ?? '');
      await admin.query(CREATE_ROLE_SQL);
      worker = createPool(databaseUrl ?? '');
      worker.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    });
    afterAll(async () => {
      await worker.end();
      await admin.end();
    });

    it('refuses a step once the daily limit is reached, with zero gateway calls', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: BERLIN });
      const { day } = await starts(BERLIN);
      await spend(input, after(day, 1), priced(1_200_000));
      const failure = await failureOf(input);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(failure.details).toEqual([{ period: 'daily', limit: ONE_DOLLAR, spent: 1_200_000 }]);
      expect(gatewayCalls).toHaveLength(0);
    });

    it('runs a step while spend is below the limit, ignoring unpriced calls and other events', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: ONE_DOLLAR, timezone: BERLIN });
      const { day } = await starts(BERLIN);
      await spend(input, after(day, 1), priced(400_000));
      await spend(input, after(day, 2), { model: 'm', pricingKnown: false });
      await spend(input, after(day, 3), { costUsdMicros: 9_000_000 }, 'agent.reply');
      const out = await acts().runAgentStep(input);
      expect(out.kind).toBe('replied');
      expect(gatewayCalls).toHaveLength(1);
    });

    it("excludes yesterday's spend across midnight in the budget timezone", async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: BERLIN });
      const { day } = await starts(BERLIN);
      await spend(input, after(day, -1), priced(5 * ONE_DOLLAR));
      await acts().runAgentStep(input);
      expect(gatewayCalls).toHaveLength(1);
      await spend(input, after(day, 1), priced(ONE_DOLLAR));
      expect((await failureOf({ ...input, taskId: ulid() })).type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(gatewayCalls).toHaveLength(1);
    });

    it('checks the monthly limit independently of the daily one', async () => {
      const input = await fixture({
        daily: 10 * ONE_DOLLAR,
        monthly: ONE_DOLLAR,
        timezone: BERLIN,
      });
      const { month } = await starts(BERLIN);
      await spend(input, after(month, 1), priced(2 * ONE_DOLLAR));
      const failure = await failureOf(input);
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(failure.details).toEqual([
        { period: 'monthly', limit: ONE_DOLLAR, spent: 2 * ONE_DOLLAR },
      ]);
      expect(gatewayCalls).toHaveLength(0);
    });

    it('is unlimited without a budget row or with a null limit', async () => {
      const none = await fixture();
      await spend(none, new Date(), priced(100 * ONE_DOLLAR));
      expect((await acts().runAgentStep(none)).kind).toBe('replied');
      const nulls = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      await spend(nulls, new Date(), priced(100 * ONE_DOLLAR));
      expect((await acts().runAgentStep(nulls)).kind).toBe('replied');
      expect(gatewayCalls).toHaveLength(1);
    });

    it("does not count another agent's spend", async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      const other = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      await spend({ ...input, agentId: other.agentId }, new Date(), priced(5 * ONE_DOLLAR));
      expect((await acts().runAgentStep(input)).kind).toBe('replied');
    });
  },
);
