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
 * tokens likewise at the cache-write price, falling back to the input rate; the part written
 * with a 1h TTL (`cacheWrite1hTokens`, when the provider splits it) is billed at the 1h write
 * price instead, falling back to the cache-write price. Counts are clamped so the input buckets
 * never exceed the total and no term is negative.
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
    writeMicros(write, usage.cacheWrite1hTokens ?? 0, pricing) +
    usage.outputTokens * pricing.outputPerMillion;
  return Math.floor(micros + HALF + EPSILON);
}

/** Unrounded cost of `write` cache-write tokens, of which `long` were written with a 1h TTL. */
function writeMicros(write: number, long: number, pricing: CatalogPricing): number {
  const hour = Math.min(Math.max(long, 0), write);
  const rate = pricing.cacheWritePerMillion ?? pricing.inputPerMillion;
  return (write - hour) * rate + hour * (pricing.cacheWrite1hPerMillion ?? rate);
}
