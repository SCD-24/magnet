/**
 * Budget enforcement in runAgentStep over real Postgres RLS (pool = a test role inheriting
 * agent_worker_writer, like the deployed worker role) with a fake model gateway.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it. event_log.event is append-only, so fixtures (unique ids per run) are
 * never cleaned up.
 */
import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_BUDGET_EXCEEDED, createActivities } from './index.js';
import type { GenerateRequest, GenerateResult } from './index.js';
import { base, textRes, useRes } from './step-harness.js';
import type { CatalogueModel, DefaultBudget } from './budget.js';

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
const INSERT_USER_DEFAULT = `INSERT INTO runtime.agent_budget_default (user_id, daily_usd_micros) VALUES ($1, $2)`;
/** Start of the budget day / month (in zone $1) as an ISO string. */
const PERIOD_STARTS = `SELECT
  (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS day_start,
  (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1) AS month_start`;

const BERLIN = 'Europe/Berlin';
const allowDone = create(ActionOutcomeSchema, {
  outcome: Outcome.ALLOW,
  result: new TextEncoder().encode('done'),
});
const ONE_DOLLAR = 1_000_000;
const MINUTE_MS = 60_000;

describe.skipIf(databaseUrl === undefined)(
  'agent budget enforcement (requires DATABASE_URL)',
  () => {
    let admin: pg.Pool;
    let worker: pg.Pool;
    let gatewayCalls: GenerateRequest[] = [];
    const free = (): GenerateResult => ({
      ...textRes('ok'),
      costUsdMicros: 0n,
      pricingKnown: true,
    });
    let reply: () => GenerateResult = free;
    let catalogue: CatalogueModel[] = [];
    let listCalls = 0;

    const acts = (defaultBudget?: DefaultBudget) =>
      createActivities({
        ...(defaultBudget !== undefined && { defaultBudget }),
        model: {
          generate: (req) => {
            gatewayCalls.push(req);
            return Promise.resolve(reply());
          },
          listModels: () => {
            listCalls++;
            return Promise.resolve({ models: catalogue });
          },
        },
        pool: worker,
        guardClientFor: () => ({
          proposeAction: () => Promise.resolve(allowDone),
          closeSecretWindows: () => Promise.resolve(0),
          getGateMode: () => Promise.resolve('off'),
        }),
      });
    /** The step.model_call payloads recorded for a task, oldest first. */
    const recorded = async (input: RunAgentStepInput): Promise<Record<string, unknown>[]> => {
      const res = await withUserContext(admin, input.userId, (c) =>
        c.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'step.model_call' ORDER BY id",
          [input.taskId],
        ),
      );
      return res.rows.map((r) => r.payload);
    };
    const toolCall = (cost: number | undefined): GenerateResult => ({
      ...useRes('echo'),
      ...(cost === undefined ? {} : { costUsdMicros: BigInt(cost), pricingKnown: true }),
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
      reply = free;
      catalogue = [];
      listCalls = 0;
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

    it('holds an agent with no budget row to the deployment default, a saved row wins', async () => {
      const limits: DefaultBudget = {
        dailyUsdMicros: ONE_DOLLAR,
        monthlyUsdMicros: 5 * ONE_DOLLAR,
      };
      const none = await fixture();
      expect((await acts(limits).runAgentStep(none)).kind).toBe('replied');
      await spend(none, new Date(), priced(2 * ONE_DOLLAR));
      const stop = await acts(limits)
        .runAgentStep({ ...none, taskId: ulid() })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(stop).toBeInstanceOf(ApplicationFailure);
      const failure = stop as ApplicationFailure;
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(failure.details).toEqual([
        { period: 'daily', limit: ONE_DOLLAR, spent: 2 * ONE_DOLLAR, defaultBudget: true },
      ]);
      expect(gatewayCalls).toHaveLength(1);
      // Both periods off = the earlier unlimited behaviour.
      const off = { dailyUsdMicros: 0, monthlyUsdMicros: 0 };
      expect((await acts(off).runAgentStep({ ...none, taskId: ulid() })).kind).toBe('replied');
      // A saved row, even with null limits, wins over the default.
      const saved = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      await spend(saved, new Date(), priced(100 * ONE_DOLLAR));
      expect((await acts(limits).runAgentStep(saved)).kind).toBe('replied');
    });

    it('holds an agent with no budget row to the user default; a saved row wins', async () => {
      const env: DefaultBudget = { dailyUsdMicros: 100 * ONE_DOLLAR, monthlyUsdMicros: 0 };
      const setDefault = (i: RunAgentStepInput, d: number | null) =>
        withUserContext(admin, i.userId, (c) => c.query(INSERT_USER_DEFAULT, [i.userId, d]));
      const none = await fixture();
      await setDefault(none, ONE_DOLLAR);
      expect((await acts(env).runAgentStep(none)).kind).toBe('replied');
      await spend(none, new Date(), priced(2_000_000));
      await expect(acts(env).runAgentStep({ ...none, taskId: ulid() })).rejects.toMatchObject({
        type: AGENT_BUDGET_EXCEEDED,
        details: [{ period: 'daily', limit: ONE_DOLLAR, spent: 2_000_000, source: 'user_default' }],
      });
      const saved = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      await setDefault(saved, ONE_DOLLAR);
      await spend(saved, new Date(), priced(500 * ONE_DOLLAR));
      expect((await acts(env).runAgentStep(saved)).kind).toBe('replied');
    });

    it('stops a multi-call step mid-loop once its own calls reach the limit', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      reply = () => toolCall(600_000);
      const failure = await failureOf(input);
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.details).toEqual([{ period: 'daily', limit: ONE_DOLLAR, spent: 1_200_000 }]);
      expect(gatewayCalls).toHaveLength(2);
      // The failed attempt's two calls are recorded, so the next task sees them.
      const events = await recorded(input);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ costUsdMicros: 1_200_000, pricingKnown: true });
      const next = { ...input, taskId: ulid() };
      expect((await failureOf(next)).type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(gatewayCalls).toHaveLength(2);
    });

    it('estimates an unpriced call from the catalogue and counts it against the budget', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      catalogue = [
        { provider: 'p', model: 'cheap', pricing: { inputPerMillion: 1, outputPerMillion: 2 } },
        { provider: 'p', model: 'dear', pricing: { inputPerMillion: 100, outputPerMillion: 200 } },
      ];
      // 1000 in + 1000 out at the dearest price = 300_000 micros per call.
      reply = () => ({
        ...useRes('echo'),
        provider: 'p',
        inputTokens: 1000,
        outputTokens: 1000,
        costUsdMicros: 0n,
        pricingKnown: false,
      });
      const failure = await failureOf(input);
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(gatewayCalls).toHaveLength(4);
      expect(listCalls).toBe(1);
      const [event] = await recorded(input);
      expect(event).toMatchObject({
        costUsdMicros: 1_200_000,
        pricingKnown: false,
        costEstimated: true,
      });
    });

    it('fails closed when a limited agent has an unpriced call and no catalogue price', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      reply = () => ({ ...textRes('ok'), costUsdMicros: 0n, pricingKnown: false });
      const failure = await failureOf(input);
      expect(failure.nonRetryable).toBe(true);
      expect(failure.type).toBe('AgentBudgetUnpriced');
      expect(gatewayCalls).toHaveLength(1);
      expect(await recorded(input)).toHaveLength(1);
    });

    it('lets an unlimited agent run unpriced calls without a catalogue lookup', async () => {
      const input = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      reply = () => ({ ...textRes('ok'), costUsdMicros: 0n, pricingKnown: false });
      expect((await acts().runAgentStep(input)).kind).toBe('replied');
      expect(listCalls).toBe(0);
    });

    it('stops after the call that crosses the limit, counting a round-3 step total', async () => {
      const input = await fixture({ daily: 250_000, monthly: null, timezone: 'UTC' });
      reply = () => toolCall(100_000);
      const failure = await failureOf(input);
      expect(failure.type).toBe(AGENT_BUDGET_EXCEEDED);
      expect(failure.details).toEqual([{ period: 'daily', limit: 250_000, spent: 300_000 }]);
      expect(gatewayCalls).toHaveLength(3);
      expect(await recorded(input)).toEqual([expect.objectContaining({ costUsdMicros: 300_000 })]);
    });

    it('counts usage carried from a suspended step before the first call', async () => {
      const input = await fixture({ daily: 100_000, monthly: null, timezone: 'UTC' });
      const usage = { model: 'm', provider: 'p', inputTokens: 1, outputTokens: 1 };
      const carried = { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0, costUsdMicros: 90_000 };
      const resume = {
        messages: [{ role: 'user' as const, blocks: [{ type: 'text' as const, text: 'hi' }] }],
        pending: [],
        usage: { ...carried, pricingKnown: true },
      };
      reply = () => toolCall(40_000);
      const failure = await failureOf({ ...input, resume });
      // 90k carried is below the limit, so one call runs; 130k then stops the next round.
      expect(failure.details).toEqual([{ period: 'daily', limit: 100_000, spent: 130_000 }]);
      expect(gatewayCalls).toHaveLength(1);
    });

    it('bounds the overshoot of N concurrent steps to N-1 calls', async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      reply = () => ({ ...textRes('ok'), costUsdMicros: BigInt(ONE_DOLLAR), pricingKnown: true });
      const run = (i: RunAgentStepInput) =>
        acts()
          .runAgentStep(i)
          .then(
            () => 'ok',
            () => 'failed',
          );
      const steps = [0, 1, 2, 3].map(() => ({ ...input, taskId: ulid(), threadId: ulid() }));
      await Promise.all(steps.map(run));
      // One call crosses the limit; all four may read 0 spend, but none after the first lands.
      expect(gatewayCalls.length).toBeGreaterThanOrEqual(1);
      expect(gatewayCalls.length).toBeLessThanOrEqual(4);
      expect(await run({ ...input, taskId: ulid(), threadId: ulid() })).toBe('failed');
      expect(gatewayCalls.length).toBeLessThanOrEqual(4);
    });

    it("does not count another agent's spend", async () => {
      const input = await fixture({ daily: ONE_DOLLAR, monthly: null, timezone: 'UTC' });
      const other = await fixture({ daily: null, monthly: null, timezone: 'UTC' });
      await spend({ ...input, agentId: other.agentId }, new Date(), priced(5 * ONE_DOLLAR));
      expect((await acts().runAgentStep(input)).kind).toBe('replied');
    });
  },
);
