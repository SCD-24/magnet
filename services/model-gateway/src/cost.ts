import type { CatalogPricing } from './provider-catalog.js';
import type { ProviderUsage } from './providers/types.js';

const EPSILON = 1e-9;
const HALF = 0.5;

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

function writeMicros(write: number, long: number, pricing: CatalogPricing): number {
  const hour = Math.min(Math.max(long, 0), write);
  const rate = pricing.cacheWritePerMillion ?? pricing.inputPerMillion;
  return (write - hour) * rate + hour * (pricing.cacheWrite1hPerMillion ?? rate);
}
