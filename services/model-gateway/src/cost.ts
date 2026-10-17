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
 * the catalogue's cache price when it has one, otherwise at the input rate; cache-write
 * tokens are billed at the input rate.
 * @param usage - token usage of the call.
 * @param pricing - catalogue list price in USD per million tokens.
 * @returns the cost in micro-dollars (0 for zero usage).
 */
export function costMicros(usage: ProviderUsage, pricing: CatalogPricing): number {
  const cached = Math.min(Math.max(usage.cacheReadTokens, 0), usage.inputTokens);
  const cacheRate = pricing.cacheReadPerMillion ?? pricing.inputPerMillion;
  const micros =
    (usage.inputTokens - cached) * pricing.inputPerMillion +
    cached * cacheRate +
    usage.outputTokens * pricing.outputPerMillion;
  return Math.floor(micros + HALF + EPSILON);
}
