import { describe, expect, it } from 'vitest';
import { estimateMicros } from './budget.js';
import type { CatalogueModel } from './budget.js';

const catalogue: CatalogueModel[] = [
  { provider: 'a', model: 'small', pricing: { inputPerMillion: 1, outputPerMillion: 5 } },
  { provider: 'a', model: 'big', pricing: { inputPerMillion: 3, outputPerMillion: 15 } },
  { provider: 'b', model: 'x', pricing: { inputPerMillion: 10, outputPerMillion: 50 } },
  { provider: 'c', model: 'unlisted' },
];

describe('estimateMicros', () => {
  it("prices tokens at the highest prices of the serving provider's catalogue", () => {
    const reply = { provider: 'a', inputTokens: 1000, outputTokens: 100 };
    expect(estimateMicros(catalogue, reply)).toBe(4500n);
  });

  it('falls back to every provider when the serving provider lists no price', () => {
    const reply = { provider: 'c', inputTokens: 10, outputTokens: 1 };
    expect(estimateMicros(catalogue, reply)).toBe(150n);
  });

  it('rounds fractional micro-dollars up', () => {
    const models: CatalogueModel[] = [
      { provider: 'a', model: 'm', pricing: { inputPerMillion: 0.5, outputPerMillion: 0.5 } },
    ];
    expect(estimateMicros(models, { provider: 'a', inputTokens: 1, outputTokens: 0 })).toBe(1n);
  });

  it('returns undefined when no model has a price', () => {
    const reply = { provider: 'a', inputTokens: 1, outputTokens: 1 };
    expect(estimateMicros([{ provider: 'a', model: 'm' }], reply)).toBeUndefined();
    expect(estimateMicros([], reply)).toBeUndefined();
  });
});
