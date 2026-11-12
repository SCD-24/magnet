import { describe, expect, it } from 'vitest';
import { costMicros } from './cost.js';

const usage = (
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
});

describe('costMicros', () => {
  const pricing = { inputPerMillion: 3, outputPerMillion: 15 };

  it('prices 1M input @ $3/M plus 500k output @ $15/M at 10,500,000 micros', () => {
    expect(costMicros(usage(1_000_000, 500_000), pricing)).toBe(10_500_000);
  });

  it('bills cached tokens at the input rate when there is no cache price', () => {
    expect(costMicros(usage(1_000_000, 0, 400_000), pricing)).toBe(3_000_000);
  });

  it('bills cached-read tokens at the cache price when present', () => {
    const p = { ...pricing, cacheReadPerMillion: 0.3 };
    // 600k @ 3 + 400k @ 0.3 = 1,800,000 + 120,000
    expect(costMicros(usage(1_000_000, 0, 400_000), p)).toBe(1_920_000);
  });

  it('bills cache-write tokens at the write price when present', () => {
    const p = { ...pricing, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75 };
    // 500k @ 3 + 300k @ 0.3 + 200k @ 3.75 = 1,500,000 + 90,000 + 750,000
    expect(costMicros(usage(1_000_000, 0, 300_000, 200_000), p)).toBe(2_340_000);
  });

  it('bills 1h cache writes at the 1h price and the rest at the write price', () => {
    const p = { ...pricing, cacheWritePerMillion: 3.75, cacheWrite1hPerMillion: 6 };
    // 100k @ 3 + 50k (5m) @ 3.75 + 20k (1h) @ 6 = 300,000 + 187,500 + 120,000
    const split = { ...usage(170_000, 0, 0, 70_000), cacheWrite1hTokens: 20_000 };
    expect(costMicros(split, p)).toBe(607_500);
    // without the split every write is billed at the write price: 100k @ 3 + 70k @ 3.75
    expect(costMicros(usage(170_000, 0, 0, 70_000), p)).toBe(562_500);
  });

  it('bills cache-write tokens at the input rate when there is no write price', () => {
    expect(costMicros(usage(1_000_000, 0, 0, 200_000), pricing)).toBe(3_000_000);
  });

  it('never goes negative when reads plus writes exceed the input total', () => {
    const p = { ...pricing, cacheWritePerMillion: 3.75 };
    const cost = costMicros(usage(100, 0, 80, 80), p);
    expect(cost).toBeGreaterThanOrEqual(0);
    // uncached clamps to 0; reads capped by input, writes by the remainder
    expect(cost).toBe(Math.floor(80 * 3 + 20 * 3.75 + 0.5));
  });

  it('is zero for zero usage', () => {
    expect(costMicros(usage(0, 0), pricing)).toBe(0);
  });

  it('rounds half up to whole micros', () => {
    const p = { inputPerMillion: 0.5, outputPerMillion: 0 };
    expect(costMicros(usage(1, 0), p)).toBe(1);
    expect(costMicros(usage(3, 0), p)).toBe(2);
    expect(costMicros(usage(1, 0), { inputPerMillion: 0.4, outputPerMillion: 0 })).toBe(0);
  });
});
