import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { ID, allKeys, okReply, req, setup } from './generate.test.helpers.js';

const usageReply = {
  ...okReply,
  usage: { inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
};

const catalogWith = (priceOf: ReturnType<typeof vi.fn>) =>
  ({
    list: vi.fn(),
    has: vi.fn(async () => 'yes'),
    priceOf,
    maxOutputOf: vi.fn(() => undefined),
  }) as unknown as GenerateDeps['catalog'];

describe('Generate cost', () => {
  it('returns cost and pricing_known for a priced OpenRouter model, logging cost only', async () => {
    const priceOf = vi.fn(() => ({ inputPerMillion: 3, outputPerMillion: 15 }));
    const { handler, adapters, lines } = setup(
      vi.fn(async () => usageReply),
      allKeys(),
      catalogWith(priceOf),
    );
    const res = await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    expect([res.costUsdMicros, res.pricingKnown]).toEqual([10_500_000n, true]);
    expect(priceOf).toHaveBeenCalledWith(
      'openrouter',
      allKeys()[`${ID}/openrouter`],
      'meta/llama:free',
    );
    expect(adapters.openrouter.generate).toHaveBeenCalledTimes(1);
    const logged = lines.join('');
    expect(logged).toContain('"costUsdMicros":10500000');
    expect(logged).not.toMatch(/secret prompt|sk-or/);
  });

  it('still succeeds with cost 0 and pricing_known=false for an unpriced model', async () => {
    const priceOf = vi.fn(() => undefined);
    const { handler } = setup(
      vi.fn(async () => usageReply),
      allKeys(),
      catalogWith(priceOf),
    );
    const res = await handler(req({ provider: 'openrouter', model: 'meta/llama:free' }));
    expect([res.costUsdMicros, res.pricingKnown, res.text]).toEqual([0n, false, 'Hello world']);
  });

  it('gives pricing_known=false when no catalogue is configured', async () => {
    const { handler } = setup(vi.fn(async () => usageReply));
    const res = await handler(req());
    expect([res.costUsdMicros, res.pricingKnown]).toEqual([0n, false]);
  });
});
