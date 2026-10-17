import { describe, expect, it } from 'vitest';
import { costMicros } from './cost.js';

const usage = (inputTokens: number, outputTokens: number, cacheReadTokens = 0) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens: 0,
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
