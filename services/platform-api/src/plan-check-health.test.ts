import { PlanCheckHealth } from '@magnet/api-contract/plan-view';
import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { loadCheckHealth } from './plan-check-health.js';
import { loadPlanChecks } from './plan-checks-store.js';

const PLAN = { id: ulid(), repo_key: 'git.example.org/team/app' };
const AGENT = ulid();
const SLOW = 'percentile_cont';
const FLAKY_TESTS = 'split AS';
const FLAKY_CHECKS = 'bool_or(x.flaky)';
const DURATIONS = 'row_number()';
const SETTINGS = 'dev_settings_for';

interface Answers {
  slow?: unknown[];
  tests?: unknown[];
  checks?: unknown[];
  durations?: unknown[];
  percent?: number;
  fail?: string;
}

/** A pool whose health queries answer by the marker of their SQL; `fail` makes one reject. */
function pool(a: Answers) {
  return fakePool({
    handler: (sql) => {
      if (a.fail !== undefined && sql.includes(a.fail)) return new Error('boom');
      if (sql.includes(SLOW)) return a.slow ?? [];
      if (sql.includes(FLAKY_TESTS)) return a.tests ?? [];
      if (sql.includes(FLAKY_CHECKS)) return a.checks ?? [];
      if (sql.includes(DURATIONS)) return a.durations ?? [];
      if (sql.includes(SETTINGS)) {
        const values =
          a.percent === undefined
            ? {}
            : { check_budget_percent: { value: a.percent, source: 'user' } };
        return [{ r: values }];
      }
      return undefined;
    },
  });
}

/** The newest-first durations of a check as the durations query answers them. */
const durations = (id: string, ms: number[]) =>
  ms.map((duration_ms, i) => ({ check_id: id, n: i + 1, duration_ms, agent_id: AGENT }));

describe('loadCheckHealth', () => {
  it('shapes the rows, cuts names to 300 characters and keeps each list within its bound', async () => {
    const test = (i: number) => ({
      check_id: 'unit',
      name: 'n'.repeat(400),
      median_ms: i,
      runs: 3,
    });
    const p = pool({
      slow: Array.from({ length: 12 }, (_, i) => test(i)),
      tests: [{ check_id: 'unit', name: 'a > b', flaky_runs: 2, runs: 5 }],
      checks: Array.from({ length: 20 }, (_, i) => ({
        check_id: `c${String(i)}`,
        flaky_runs: 1,
        runs: 4,
      })),
    });
    const health = await loadCheckHealth(p.pool as never, PLAN);
    expect(PlanCheckHealth.parse(health)).toEqual(health);
    if (health.state !== 'ok') throw new Error('not ok');
    expect(health.slowest_tests).toHaveLength(10);
    expect(health.slowest_tests[0]?.name).toHaveLength(300);
    expect(health.flaky_tests).toEqual([
      { check_id: 'unit', name: 'a > b', flaky_runs: 2, runs: 5 },
    ]);
    expect(health.flaky_checks).toHaveLength(16);
    expect(
      p.calls.filter((c) => !c.sql.includes(SETTINGS)).every((c) => c.params[0] === PLAN.repo_key),
    ).toBe(true);
  });

  it('lists a check whose newest duration is over the budget of the ones before it', async () => {
    const p = pool({
      durations: [
        ...durations('unit', [30000, 10000, 10000, 10000, 10000]),
        ...durations('lint', [12000, 10000, 10000, 10000]),
        ...durations('e2e', [90000, 10000]),
      ],
    });
    const health = await loadCheckHealth(p.pool as never, PLAN);
    expect(health).toMatchObject({
      state: 'ok',
      over_budget: [{ check_id: 'unit', last_ms: 30000, median_ms: 10000, budget_ms: 15000 }],
    });
    const settings = p.calls.find((c) => c.sql.includes(SETTINGS));
    expect(settings?.params).toEqual([AGENT, PLAN.repo_key]);
  });

  it("takes the user's budget share from the development settings", async () => {
    const p = pool({ durations: durations('unit', [18000, 10000, 10000, 10000]), percent: 100 });
    const health = await loadCheckHealth(p.pool as never, PLAN);
    expect(health).toMatchObject({ over_budget: [] });
    const lower = pool({ durations: durations('unit', [18000, 10000, 10000, 10000]), percent: 10 });
    expect(await loadCheckHealth(lower.pool as never, PLAN)).toMatchObject({
      over_budget: [{ budget_ms: 15000 }],
    });
  });

  it('answers empty lists without reading the settings for a repository without runs', async () => {
    const p = pool({});
    expect(await loadCheckHealth(p.pool as never, PLAN)).toEqual({
      state: 'ok',
      slowest_tests: [],
      flaky_tests: [],
      flaky_checks: [],
      over_budget: [],
    });
    expect(p.calls).toHaveLength(4);
  });
});

describe.each([SLOW, FLAKY_TESTS, FLAKY_CHECKS, DURATIONS])(
  'a failing health query (%s)',
  (fail) => {
    it('answers unavailable from loadPlanChecks and rolls back to the savepoint', async () => {
      const p = pool({ fail });
      const view = await loadPlanChecks(p.pool as never, PLAN);
      expect(view.health).toEqual({ state: 'unavailable' });
      const sqls = p.calls.map((c) => c.sql);
      expect(sqls).toContain('SAVEPOINT plan_check_health');
      expect(sqls.at(-1)).toBe('ROLLBACK TO SAVEPOINT plan_check_health');
    });
  },
);
