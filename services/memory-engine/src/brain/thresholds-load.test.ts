import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { isWholeNumber, loadThresholds } from './thresholds-load.js';
import { DEFAULT_THRESHOLDS, TUNABLE } from './thresholds.js';

const USER = '01JD0000000000000000000001';

/** A client whose one query returns these brain.threshold rows, recording what it was asked. */
function clientOf(rows: { name: string; value: number }[]) {
  const calls: unknown[][] = [];
  const client = {
    query: (sql: string, params: unknown[]) => {
      calls.push([sql, params]);
      return Promise.resolve({ rows });
    },
  } as unknown as pg.PoolClient;
  return { client, calls };
}

describe('loadThresholds', () => {
  it('falls back to the defaults when the user has no rows', async () => {
    const { client, calls } = clientOf([]);
    expect(await loadThresholds(client, USER)).toEqual(DEFAULT_THRESHOLDS);
    expect(calls[0]?.[1]).toEqual([USER]);
  });

  it('takes stored rows by name and defaults the rest; unknown names are ignored', async () => {
    const rows = [
      { name: 'strongRuns', value: 8 },
      { name: 'retestOneIn', value: 15 },
      { name: 'nonsense', value: 1 },
    ];
    const { client } = clientOf(rows);
    expect(await loadThresholds(client, USER)).toEqual({
      ...DEFAULT_THRESHOLDS,
      strongRuns: 8,
      retestOneIn: 15,
    });
  });

  it('clamps a stored value below the floor up to the floor', async () => {
    const { client } = clientOf([
      { name: 'activationTasks', value: 1 },
      { name: 'surpriseSuccessRate', value: 0.1 },
      { name: 'retestOneIn', value: 2 },
    ]);
    const t = await loadThresholds(client, USER);
    expect(t).toMatchObject({ activationTasks: 2, surpriseSuccessRate: 0.7, retestOneIn: 5 });
  });

  it('clamps a stored value above the ceiling down to the ceiling', async () => {
    const { client } = clientOf(TUNABLE.map((u) => ({ name: u.name, value: u.ceiling * 10 })));
    const t = await loadThresholds(client, USER);
    for (const u of TUNABLE) expect(t[u.name]).toBe(u.ceiling);
    expect(t).toMatchObject({ archiveAfterDays: 180, retestOneIn: 20, demotionFailures: 4 });
  });

  it('rounds a stored fractional integer tunable to the nearest whole number', async () => {
    const { client } = clientOf([
      { name: 'retestOneIn', value: 5.3 },
      { name: 'strongRuns', value: 7.6 },
    ]);
    const t = await loadThresholds(client, USER);
    expect(t).toMatchObject({ retestOneIn: 5, strongRuns: 8 });
  });

  it('keeps the rate fractional and counts every other tunable as whole', async () => {
    const { client } = clientOf([{ name: 'surpriseSuccessRate', value: 0.853 }]);
    expect((await loadThresholds(client, USER)).surpriseSuccessRate).toBe(0.853);
    for (const u of TUNABLE) expect(isWholeNumber(u.name)).toBe(u.name !== 'surpriseSuccessRate');
  });
});
