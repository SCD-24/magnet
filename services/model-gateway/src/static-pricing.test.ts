import { describe, expect, it } from 'vitest';
import { PRICES_AS_OF, allStaticPrices, staticPricing } from './static-pricing.js';

describe('staticPricing', () => {
  it('returns the exact-match Anthropic price with the default 5m cache write', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5')).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
    });
  });

  it('returns the exact-match OpenAI price', () => {
    expect(staticPricing('openai', 'gpt-5')).toEqual({
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    });
  });

  it('resolves an Anthropic dated suffix', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5-20250929')).toEqual(
      staticPricing('anthropic', 'claude-sonnet-4-5'),
    );
  });

  it('resolves an OpenAI dated suffix', () => {
    expect(staticPricing('openai', 'gpt-4o-2024-08-06')).toEqual(staticPricing('openai', 'gpt-4o'));
  });

  it('does not apply one provider dated suffix pattern to the other', () => {
    expect(staticPricing('openai', 'gpt-4o-20240806')).toBeUndefined();
    expect(staticPricing('anthropic', 'claude-sonnet-4-5-2025-09-29')).toBeUndefined();
  });

  it('does not prefix-match sibling models', () => {
    expect(staticPricing('openai', 'gpt-5-mini')).not.toEqual(staticPricing('openai', 'gpt-5'));
    expect(staticPricing('anthropic', 'claude-opus-4-1-20250805')).toEqual(
      staticPricing('anthropic', 'claude-opus-4-1'),
    );
    expect(staticPricing('anthropic', 'claude-opus-4-9-20250805')).toBeUndefined();
    expect(staticPricing('openai', 'gpt-5-nano-extra')).toBeUndefined();
    expect(staticPricing('openai', 'gpt-5.9')).toBeUndefined();
    expect(staticPricing('anthropic', 'claude-unknown-9')).toBeUndefined();
  });

  it('returns undefined for providers without a static table', () => {
    expect(staticPricing('openrouter', 'gpt-5')).toBeUndefined();
  });

  it('picks the 5m or 1h cache write price per TTL', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5', '5m')?.cacheWritePerMillion).toBe(3.75);
    expect(staticPricing('anthropic', 'claude-sonnet-4-5', '1h')?.cacheWritePerMillion).toBe(6);
  });

  it('returns a fresh object each call', () => {
    const first = staticPricing('openai', 'gpt-5');
    if (first) first.inputPerMillion = 999;
    expect(staticPricing('openai', 'gpt-5')?.inputPerMillion).toBe(1.25);
  });

  it('holds only finite, non-negative prices', () => {
    for (const entry of allStaticPrices()) {
      for (const value of Object.values(entry)) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('exposes an ISO as-of date', () => {
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
