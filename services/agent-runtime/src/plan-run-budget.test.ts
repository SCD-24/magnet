import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { budgetTimeoutS, loadBudgets, overBudget } from './plan-run-budget.js';
import type { ApprovedCheck, PlanRunRow } from './plan-run-store.js';

const check = (id: string, tier: 'setup' | 'fast' | 'slow', timeoutS = 600): ApprovedCheck => ({
  ...{ id, tier, command: `pnpm ${id}`, scriptSha256: 'a'.repeat(64) },
  ...{ approvalHash: 'b'.repeat(64), reportPath: null, timeoutS },
});
const RUN = { plan: { repoKey: 'git.example.org/team/app' } } as Pick<PlanRunRow, 'plan'>;

/** A client whose one query answers the given durations (seconds) per check id. */
function client(history: Record<string, number[]>) {
  const rows = Object.entries(history).flatMap(([check_id, list]) =>
    list.map((s) => ({ check_id, duration_ms: s * 1000 })),
  );
  const query = vi.fn().mockResolvedValue({ rows });
  return { query, c: { query } as unknown as pg.PoolClient };
}

describe('budgetTimeoutS', () => {
  it('is the budget in whole seconds, rounded up', () => {
    expect(budgetTimeoutS(600, 12_300)).toBe(13);
  });

  it('keeps the approved timeout when the budget is above it', () => {
    // median 500 s at 50 % is 750 s, above the approved 600 s
    expect(budgetTimeoutS(600, 750_000)).toBe(600);
  });

  it('is at least 1 s', () => {
    expect(budgetTimeoutS(600, 0)).toBe(1);
  });
});

describe('overBudget', () => {
  it('is true only for a duration above the budget', () => {
    const budget = { medianMs: 10_000, budgetMs: 15_000 };
    expect(overBudget({ durationMs: 15_001 }, budget)).toBe(true);
    expect(overBudget({ durationMs: 15_000 }, budget)).toBe(false);
    expect(overBudget({ durationMs: null }, budget)).toBe(false);
  });
});

describe('loadBudgets', () => {
  it('reads all non-setup checks in one query and applies the percent and the 5 s floor', async () => {
    const { c, query } = client({ unit: [100, 100, 100], lint: [2, 2, 2] });
    const checks = [check('setup', 'setup'), check('unit', 'fast'), check('lint', 'fast')];
    const budgets = await loadBudgets(c, RUN, checks, 50);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![1]).toEqual([RUN.plan.repoKey, ['unit', 'lint'], 10]);
    expect(budgets.get('unit')).toEqual({ medianMs: 100_000, budgetMs: 150_000 });
    expect(budgets.get('lint')).toEqual({ medianMs: 2000, budgetMs: 7000 });
  });

  it('gives no budget to a check with fewer than 3 samples', async () => {
    const { c } = client({ unit: [100, 100], lint: [2, 2, 2] });
    const budgets = await loadBudgets(c, RUN, [check('unit', 'fast'), check('lint', 'fast')], 50);
    expect([...budgets.keys()]).toEqual(['lint']);
  });

  it('gives the setup check no budget and reads nothing when only it is given', async () => {
    const { c, query } = client({ setup: [5, 5, 5] });
    const budgets = await loadBudgets(c, RUN, [check('setup', 'setup')], 50);
    expect(budgets.size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
});
