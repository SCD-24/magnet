import { describe, expect, it } from 'vitest';
import { baseRates } from './base-rates.js';
import type { OutcomeRecord } from './base-rates.js';
import { ladder } from './keys.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

const NOW = new Date('2026-11-07T00:00:00Z');
const shape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };

function outcome(over: Partial<OutcomeRecord> = {}, daysAgo = 1): OutcomeRecord {
  return {
    callShape: shape,
    status: 'ok',
    occurredAt: new Date(NOW.getTime() - daysAgo * MS_PER_DAY),
    ...over,
  };
}

describe('baseRates', () => {
  it('cold start: fewer than 3 observations yields no rate at any level', () => {
    expect(baseRates([outcome(), outcome()], NOW).size).toBe(0);
  });

  it('counts at every ladder level once 3 observations exist', () => {
    const rates = baseRates([outcome(), outcome(), outcome({ status: 'error' })], NOW);
    expect(rates.size).toBe(ladder(shape).length);
    for (const key of ladder(shape)) {
      expect(rates.get(key)).toMatchObject({ observations: 3, successes: 2 });
    }
  });

  it('counts blocked as a failure', () => {
    const rates = baseRates([outcome(), outcome(), outcome({ status: 'blocked' })], NOW);
    expect(rates.get(ladder(shape)[0]!)?.successes).toBe(2);
  });

  it('drops outcomes older than the window and keeps those inside it', () => {
    const inside = outcome({}, BASE_RATE_WINDOW_DAYS - 1);
    const outside = outcome({}, BASE_RATE_WINDOW_DAYS + 1);
    expect(baseRates([inside, inside, outside], NOW).size).toBe(0);
    expect(baseRates([inside, inside, inside, outside], NOW).get('shell')?.observations).toBe(3);
  });

  it('ignores outcomes in the future', () => {
    expect(baseRates([outcome(), outcome(), outcome({}, -1)], NOW).size).toBe(0);
  });

  it('sets windowStart to now minus the window', () => {
    const rate = baseRates([outcome(), outcome(), outcome()], NOW).get('shell');
    expect(rate?.windowStart.getTime()).toBe(NOW.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  });

  it('rolls shapes up to shared parents and keeps shape-level rates separate', () => {
    const other = { ...shape, subcommand: 'fetch' };
    const rows = [outcome(), outcome(), outcome(), outcome({ callShape: other })];
    const rates = baseRates(rows, NOW);
    expect(rates.get('shell')?.observations).toBe(4);
    expect(rates.get(ladder(other)[0]!)).toBeUndefined();
  });

  it('computes medians for duration and result size, ignoring missing values', () => {
    const rows = [
      outcome({ durationMs: 10, resultBytes: 100 }),
      outcome({ durationMs: 30, resultBytes: 300 }),
      outcome({ durationMs: 20 }),
    ];
    const rate = baseRates(rows, NOW).get('shell');
    expect(rate?.durationMsP50).toBe(20);
    expect(rate?.resultBytesP50).toBe(200);
  });

  it('leaves medians undefined when nothing was measured', () => {
    const rate = baseRates([outcome(), outcome(), outcome()], NOW).get('shell');
    expect(rate?.durationMsP50).toBeUndefined();
  });
});
