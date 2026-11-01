import type { CatalogPricing } from './provider-catalog.js';
import type { ProviderUsage } from './providers/types.js';

/** Guards float error on exact .5 boundaries before rounding half up. */
const EPSILON = 1e-9;
const HALF = 0.5;

/**
 * Cost of one call in whole micro-dollars (USD x 1e6), rounded half up. A price of P USD per
 * million tokens is exactly P micro-dollars per token, so no scaling is needed.
 *
 * `usage.inputTokens` is the TOTAL including cached tokens. Cached-read tokens are billed at
 * the catalogue's cache-read price when it has one, otherwise at the input rate; cache-write
 * tokens likewise at the cache-write price, falling back to the input rate. Counts are clamped
 * so the three input buckets never exceed the total and no term is negative.
 * @param usage - token usage of the call.
 * @param pricing - catalogue list price in USD per million tokens.
 * @returns the cost in micro-dollars (0 for zero usage).
 */
export function costMicros(usage: ProviderUsage, pricing: CatalogPricing): number {
  const read = Math.min(Math.max(usage.cacheReadTokens, 0), usage.inputTokens);
  const write = Math.min(Math.max(usage.cacheWriteTokens, 0), usage.inputTokens - read);
  const uncached = Math.max(0, usage.inputTokens - read - write);
  const micros =
    uncached * pricing.inputPerMillion +
    read * (pricing.cacheReadPerMillion ?? pricing.inputPerMillion) +
    write * (pricing.cacheWritePerMillion ?? pricing.inputPerMillion) +
    usage.outputTokens * pricing.outputPerMillion;
  return Math.floor(micros + HALF + EPSILON);
}
