import { fakePool } from '@magnet/db/testing';
import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { AGENT_BUDGET_EXCEEDED, createStepBudget } from './budget.js';
import { SPEND_REFRESH_CALLS, SPEND_REFRESH_MS } from './budget-running.js';
import type { BudgetSpendRow } from './budget-running.js';
import { base, harness, textRes } from './step-harness.js';

const LIMIT = 1_000_000;
const unlimited = { daily: null, monthly: null, today: '0', month: '0' };
const daily = (limit: number, today: number): BudgetSpendRow => ({
  daily: String(limit),
  monthly: null,
  today: String(today),
  month: String(today),
});

/** A fake pool answering the spend read with `row()`, counting the reads. */
function spendPool(row: () => BudgetSpendRow | undefined) {
  const isRead = (sql: string) => sql.includes('agent_period_spend');
  const { pool, calls } = fakePool({
    handler: (sql) => {
      if (!isRead(sql)) return undefined;
      const r = row();
      return r === undefined ? [] : [r];
    },
  });
  return { pool, reads: () => calls.filter((c) => isRead(c.sql)).length };
}

/** A budget guard over `row()` with a settable clock. */
function guard(row: () => BudgetSpendRow | undefined) {
  const { pool, reads } = spendPool(row);
  const clock = { ms: 0 };
  const model = { generate: () => Promise.reject(new Error('unused')) };
  const budget = createStepBudget({ pool, model, now: () => clock.ms }, base);
  return { budget, reads, clock };
}

/** The budget failure a check throws, or undefined when it passes. */
async function failureOf(check: Promise<void>): Promise<ApplicationFailure | undefined> {
  return check.then(
    () => undefined,
    (e: unknown) => e as ApplicationFailure,
  );
}

describe('step budget spend reads', () => {
  it('reads once for a step of many calls far from the limit, then on the call refresh', async () => {
    const { budget, reads } = guard(() => daily(LIMIT, 0));
    for (let i = 0; i < SPEND_REFRESH_CALLS; i++) await budget.check(BigInt(i * 1_000));
    expect(reads()).toBe(1);
    await budget.check(BigInt(SPEND_REFRESH_CALLS * 1_000));
    expect(reads()).toBe(2);
  });

  it('reads again once the refresh interval has passed', async () => {
    const { budget, reads, clock } = guard(() => daily(LIMIT, 0));
    await budget.check(0n);
    clock.ms = SPEND_REFRESH_MS - 1;
    await budget.check(0n);
    expect(reads()).toBe(1);
    clock.ms = SPEND_REFRESH_MS;
    await budget.check(0n);
    expect(reads()).toBe(2);
  });

  it('reads before every call near the limit and sees spend other steps recorded', async () => {
    let today = 850_000;
    const { budget, reads } = guard(() => daily(LIMIT, today));
    await budget.check(0n);
    await budget.check(10_000n);
    expect(reads()).toBe(1);
    // 850k + 60k is within 10% of the limit: each check now reads, as an uncached check would.
    await budget.check(60_000n);
    await budget.check(70_000n);
    expect(reads()).toBe(3);
    today = 950_000;
    const failure = await failureOf(budget.check(80_000n));
    expect(reads()).toBe(4);
    expect(failure?.type).toBe(AGENT_BUDGET_EXCEEDED);
    expect(failure?.details).toEqual([{ period: 'daily', limit: LIMIT, spent: 1_030_000 }]);
  });

  it.each([
    { limit: LIMIT, start: 0, cost: 600_000, calls: 2 },
    { limit: 250_000, start: 0, cost: 100_000, calls: 3 },
    { limit: LIMIT, start: 0, cost: 30_000, calls: 34 },
    { limit: 100_000, start: 90_000, cost: 40_000, calls: 1 },
    { limit: LIMIT, start: 1_200_000, cost: 1, calls: 0 },
  ])(
    'stops a single-task step after $calls calls of $cost (limit $limit, $start recorded)',
    async ({ limit, start, cost, calls }) => {
      const { budget } = guard(() => daily(limit, start));
      let made = 0;
      let failure: ApplicationFailure | undefined;
      while (failure === undefined && made <= calls) {
        failure = await failureOf(budget.check(BigInt(made * cost)));
        if (failure === undefined) made++;
      }
      // Same point as a read before every call: the first check whose total reaches the limit.
      expect(made).toBe(calls);
      const spent = start + calls * cost;
      expect(failure?.details).toEqual([{ period: 'daily', limit, spent }]);
    },
  );

  it('enforces nothing for an agent without a limit, with one read per refresh', async () => {
    for (const row of [undefined, unlimited]) {
      const { budget, reads } = guard(() => row);
      const huge = BigInt(100 * LIMIT);
      for (let i = 0; i < SPEND_REFRESH_CALLS; i++) await budget.check(huge);
      expect(reads()).toBe(1);
      const settled = await budget.settle({ ...textRes('ok'), pricingKnown: false });
      expect(settled.failure).toBeUndefined();
    }
  });

  it('reads the spend again when a suspended step resumes', async () => {
    let today = 0;
    const { pool, reads } = spendPool(() => daily(LIMIT, today));
    const priced = { ...textRes('ok'), costUsdMicros: 1n, pricingKnown: true };
    const { acts, requests } = harness([priced], [], undefined, { pool });
    expect((await acts.runAgentStep(base)).kind).toBe('replied');
    expect(reads()).toBe(1);
    today = LIMIT;
    const blocks = [{ type: 'text' as const, text: 'hi' }];
    const resume = { messages: [{ role: 'user' as const, blocks }], pending: [] };
    const err = await acts.runAgentStep({ ...base, resume }).catch((e: unknown) => e);
    expect(reads()).toBe(2);
    expect((err as ApplicationFailure).type).toBe(AGENT_BUDGET_EXCEEDED);
    expect(requests).toHaveLength(1);
  });
});
