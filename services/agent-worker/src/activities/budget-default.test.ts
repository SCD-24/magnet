import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  AGENT_BUDGET_EXCEEDED,
  AGENT_BUDGET_UNPRICED,
  createStepBudget,
  defaultLimits,
} from './budget.js';
import type { BudgetDeps, CatalogueModel, DefaultBudget } from './budget.js';
import type { BudgetSpendRow } from './budget-running.js';
import { base, textRes } from './step-harness.js';

const DOLLAR = 1_000_000;
const DEFAULTS: DefaultBudget = { dailyUsdMicros: 10 * DOLLAR, monthlyUsdMicros: 100 * DOLLAR };

interface Fake {
  saved?: BudgetSpendRow;
  userDefault?: Pick<BudgetSpendRow, 'daily' | 'monthly'>;
  today?: number;
  month?: number;
  catalogue?: CatalogueModel[];
}

interface Recorded {
  queries: { sql: string; values: unknown[] }[];
  warnings: string[];
  catalogueLoads: number;
}

function fakeDeps(fake: Fake, defaultBudget?: DefaultBudget): BudgetDeps & { rec: Recorded } {
  const rec: Recorded = { queries: [], warnings: [], catalogueLoads: 0 };
  const client = {
    query: (sql: string, values: unknown[] = []) => {
      rec.queries.push({ sql, values });
      if (sql.includes('FROM runtime.agent_budget_default')) {
        return Promise.resolve({ rows: fake.userDefault === undefined ? [] : [fake.userDefault] });
      }
      if (sql.includes('FROM runtime.agent_budget')) {
        return Promise.resolve({ rows: fake.saved === undefined ? [] : [fake.saved] });
      }
      if (sql.includes('usage.agent_period_spend')) {
        const row = { today: String(fake.today ?? 0), month: String(fake.month ?? 0) };
        return Promise.resolve({ rows: [row] });
      }
      return Promise.resolve({ rows: [] });
    },
    release: () => undefined,
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return {
    rec,
    pool,
    model: {
      generate: () => Promise.resolve(textRes('x')),
      listModels: () => {
        rec.catalogueLoads++;
        return Promise.resolve({ models: fake.catalogue ?? [] });
      },
    },
    logger: { warn: (_obj: object, msg: string) => void rec.warnings.push(msg) },
    ...(defaultBudget !== undefined && { defaultBudget }),
  };
}

async function checkFailure(
  deps: BudgetDeps,
  pending: bigint,
): Promise<ApplicationFailure | undefined> {
  try {
    await createStepBudget(deps, base).check(pending);
    return undefined;
  } catch (err) {
    if (err instanceof ApplicationFailure) return err;
    throw err;
  }
}

const spendQueries = (rec: Recorded) =>
  rec.queries.filter(
    (q) => q.sql.includes('agent_period_spend') && !q.sql.includes('agent_budget'),
  );

describe('defaultLimits', () => {
  it('turns positive micro-dollar defaults into row limits and 0 into no limit', () => {
    expect(defaultLimits(DEFAULTS)).toEqual({ daily: '10000000', monthly: '100000000' });
    expect(defaultLimits({ dailyUsdMicros: 0, monthlyUsdMicros: 5 })).toEqual({
      daily: null,
      monthly: '5',
    });
    expect(defaultLimits({ dailyUsdMicros: 7, monthlyUsdMicros: 0 })).toEqual({
      daily: '7',
      monthly: null,
    });
  });

  it('is undefined (no default budget) when both are 0 or the budget is absent', () => {
    expect(defaultLimits({ dailyUsdMicros: 0, monthlyUsdMicros: 0 })).toBeUndefined();
    expect(defaultLimits(undefined)).toBeUndefined();
  });
});

describe('default budget of an agent with no budget row', () => {
  it('lets the step run while UTC spend is below the default limits', async () => {
    const deps = fakeDeps({ today: 9 * DOLLAR, month: 50 * DOLLAR }, DEFAULTS);
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    const [spend] = spendQueries(deps.rec);
    expect(spend?.values).toEqual([base.agentId, 'UTC']);
  });

  it('refuses once the daily default is reached, counting this step’s pending calls', async () => {
    const deps = fakeDeps({ today: 9 * DOLLAR, month: 9 * DOLLAR }, DEFAULTS);
    const failure = await checkFailure(deps, BigInt(DOLLAR));
    expect(failure?.type).toBe(AGENT_BUDGET_EXCEEDED);
    expect(failure?.nonRetryable).toBe(true);
    expect(failure?.details).toEqual([
      { period: 'daily', limit: 10 * DOLLAR, spent: 10 * DOLLAR, defaultBudget: true },
    ]);
  });

  it('refuses once the monthly default is reached even with no spend today', async () => {
    const deps = fakeDeps({ today: 0, month: 100 * DOLLAR }, DEFAULTS);
    const failure = await checkFailure(deps, 0n);
    expect(failure?.details).toEqual([
      { period: 'monthly', limit: 100 * DOLLAR, spent: 100 * DOLLAR, defaultBudget: true },
    ]);
  });

  it('is unlimited, as before #809, when both defaults are 0 (opt-out) or absent', async () => {
    for (const off of [{ dailyUsdMicros: 0, monthlyUsdMicros: 0 }, undefined]) {
      const deps = fakeDeps({ today: 10_000 * DOLLAR, month: 10_000 * DOLLAR }, off);
      expect(await checkFailure(deps, 0n)).toBeUndefined();
      expect(spendQueries(deps.rec)).toEqual([]);
    }
  });

  it('opts out of one period with 0 and keeps the other', async () => {
    const deps = fakeDeps(
      { today: 50 * DOLLAR, month: 60 * DOLLAR },
      { dailyUsdMicros: 0, monthlyUsdMicros: 100 * DOLLAR },
    );
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    const over = fakeDeps(
      { today: 50 * DOLLAR, month: 100 * DOLLAR },
      { dailyUsdMicros: 0, monthlyUsdMicros: 100 * DOLLAR },
    );
    expect((await checkFailure(over, 0n))?.details).toEqual([
      { period: 'monthly', limit: 100 * DOLLAR, spent: 100 * DOLLAR, defaultBudget: true },
    ]);
  });

  it('never applies to an agent with a saved budget row, even one with null limits', async () => {
    const unlimited = { daily: null, monthly: null, today: String(1_000 * DOLLAR), month: '0' };
    const deps = fakeDeps({ saved: unlimited, today: 1_000 * DOLLAR }, DEFAULTS);
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    expect(spendQueries(deps.rec)).toEqual([]);
    const higher = {
      daily: String(50 * DOLLAR),
      monthly: null,
      today: String(20 * DOLLAR),
      month: '0',
    };
    expect(await checkFailure(fakeDeps({ saved: higher }, DEFAULTS), 0n)).toBeUndefined();
  });

  it('keeps the saved row’s own failure details without the default mark', async () => {
    const saved = { daily: String(DOLLAR), monthly: null, today: String(DOLLAR), month: '0' };
    const failure = await checkFailure(fakeDeps({ saved }, DEFAULTS), 0n);
    expect(failure?.details).toEqual([{ period: 'daily', limit: DOLLAR, spent: DOLLAR }]);
  });
});

describe('unpriced calls under the default budget', () => {
  const unpriced = { ...textRes('x'), provider: 'a', inputTokens: 1000, outputTokens: 100 };
  const priced: CatalogueModel[] = [
    { provider: 'a', model: 'm', pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
  ];

  it('estimates an unpriced call from the catalogue so it counts against the default', async () => {
    const deps = fakeDeps({ catalogue: priced }, DEFAULTS);
    const budget = createStepBudget(deps, base);
    await budget.check(0n);
    const costed = await budget.settle(unpriced);
    expect(costed.failure).toBeUndefined();
    expect(costed.reply).toMatchObject({ costUsdMicros: 4500n, costEstimated: true });
  });

  it('does not fail closed when nothing can price the call: it is kept and logged once', async () => {
    const deps = fakeDeps({ catalogue: [] }, DEFAULTS);
    const budget = createStepBudget(deps, base);
    await budget.check(0n);
    const first = await budget.settle(unpriced);
    const second = await budget.settle(unpriced);
    expect(first).toEqual({ reply: unpriced });
    expect(second).toEqual({ reply: unpriced });
    expect(deps.rec.warnings).toEqual(['budget.unpriced']);
    expect(deps.rec.catalogueLoads).toBe(1);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('gateway down'))],
    [
      'throws synchronously',
      (): never => {
        throw new Error('gateway down');
      },
    ],
  ])('reloads the catalogue after listModels %s once', async (_name, fail) => {
    const deps = fakeDeps({ catalogue: priced }, DEFAULTS);
    const working = deps.model.listModels;
    let calls = 0;
    deps.model.listModels = (req) => (calls++ === 0 ? fail() : working!(req));
    const budget = createStepBudget(deps, base);
    await budget.check(0n);
    const first = await budget.settle(unpriced);
    const second = await budget.settle(unpriced);
    expect(first).toEqual({ reply: unpriced });
    expect(second.reply).toMatchObject({ costUsdMicros: 4500n, costEstimated: true });
    expect(deps.rec.catalogueLoads).toBe(1);
    expect(calls).toBe(2);
    expect(deps.rec.warnings.filter((w) => w === 'budget.catalogue_load_failed')).toHaveLength(1);
  });

  it('still fails closed for a saved limit when nothing can price the call', async () => {
    const saved = { daily: String(DOLLAR), monthly: null, today: '0', month: '0' };
    const budget = createStepBudget(fakeDeps({ saved, catalogue: [] }, DEFAULTS), base);
    await budget.check(0n);
    const costed = await budget.settle(unpriced);
    expect(costed.failure?.type).toBe(AGENT_BUDGET_UNPRICED);
  });
});

describe('user default budget of an agent with no budget row', () => {
  const own = { daily: String(2 * DOLLAR), monthly: String(20 * DOLLAR) };

  it('lets the step run below the user default, read in UTC, ignoring the env default', async () => {
    const deps = fakeDeps({ userDefault: own, today: 1 * DOLLAR, month: 5 * DOLLAR }, DEFAULTS);
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    const [spend] = spendQueries(deps.rec);
    expect(spend?.values).toEqual([base.agentId, 'UTC']);
    const userQuery = deps.rec.queries.find((q) => q.sql.includes('agent_budget_default'));
    expect(userQuery?.values).toEqual([base.userId]);
  });

  it('refuses at the user default with source user_default and no defaultBudget mark', async () => {
    const deps = fakeDeps({ userDefault: own, today: 2 * DOLLAR, month: 0 }, DEFAULTS);
    const failure = await checkFailure(deps, 0n);
    expect(failure?.type).toBe(AGENT_BUDGET_EXCEEDED);
    expect(failure?.nonRetryable).toBe(true);
    expect(failure?.details).toEqual([
      { period: 'daily', limit: 2 * DOLLAR, spent: 2 * DOLLAR, source: 'user_default' },
    ]);
  });

  it('applies a user default with one period null and keeps the other', async () => {
    const monthlyOnly = { daily: null, monthly: String(20 * DOLLAR) };
    const ok = fakeDeps({ userDefault: monthlyOnly, today: 500 * DOLLAR, month: 1 }, DEFAULTS);
    expect(await checkFailure(ok, 0n)).toBeUndefined();
    const over = fakeDeps({ userDefault: monthlyOnly, month: 20 * DOLLAR }, DEFAULTS);
    expect((await checkFailure(over, 0n))?.details).toEqual([
      { period: 'monthly', limit: 20 * DOLLAR, spent: 20 * DOLLAR, source: 'user_default' },
    ]);
  });

  it('is unlimited when the user default has both limits null, even with an env default', async () => {
    const none = { daily: null, monthly: null };
    const deps = fakeDeps({ userDefault: none, today: 1_000 * DOLLAR }, DEFAULTS);
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    expect(spendQueries(deps.rec)).toEqual([]);
  });

  it('loses to a saved agent row, even one with null limits', async () => {
    const saved = { daily: null, monthly: null, today: String(1_000 * DOLLAR), month: '0' };
    const deps = fakeDeps({ saved, userDefault: own, today: 1_000 * DOLLAR }, DEFAULTS);
    expect(await checkFailure(deps, 0n)).toBeUndefined();
    expect(spendQueries(deps.rec)).toEqual([]);
    const limited = { daily: String(DOLLAR), monthly: null, today: String(DOLLAR), month: '0' };
    const failure = await checkFailure(fakeDeps({ saved: limited, userDefault: own }), 0n);
    expect(failure?.details).toEqual([{ period: 'daily', limit: DOLLAR, spent: DOLLAR }]);
  });

  it('falls back to the env default without a user row, and to unlimited without either', async () => {
    const env = fakeDeps({ today: 10 * DOLLAR }, DEFAULTS);
    expect((await checkFailure(env, 0n))?.details).toEqual([
      { period: 'daily', limit: 10 * DOLLAR, spent: 10 * DOLLAR, defaultBudget: true },
    ]);
    expect(await checkFailure(fakeDeps({ today: 1_000 * DOLLAR }), 0n)).toBeUndefined();
  });

  it('does not fail closed for an unpriced call under the user default; it is kept and logged', async () => {
    const unpriced = { ...textRes('x'), provider: 'a', inputTokens: 1000, outputTokens: 100 };
    const deps = fakeDeps({ userDefault: own, catalogue: [] }, undefined);
    const budget = createStepBudget(deps, base);
    await budget.check(0n);
    expect(await budget.settle(unpriced)).toEqual({ reply: unpriced });
    expect(deps.rec.warnings).toEqual(['budget.unpriced']);
  });
});
