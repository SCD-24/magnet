import type { StepUsage } from '@magnet/runtime-contracts';
import type { GenerateResult } from './step.js';

/** Running totals of a step's model calls; cost fields stay unset until a call reports. */
export interface UsageTotal extends Omit<GenerateResult, 'text'> {
  provider: string;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Zeroed token totals for a step's model calls. */
function emptyUsage(): UsageTotal {
  return {
    model: '',
    provider: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

/** Fold one model reply into the totals; model/provider track the latest non-empty value. */
export function addUsage(total: UsageTotal, res: GenerateResult): void {
  total.model = res.model;
  total.provider = res.provider || total.provider;
  if (res.fallbackFrom) total.fallbackFrom = res.fallbackFrom;
  if (res.costEstimated) total.costEstimated = true;
  total.inputTokens += res.inputTokens;
  total.outputTokens += res.outputTokens;
  total.cacheReadTokens += res.cacheReadTokens ?? 0;
  total.cacheWriteTokens += res.cacheWriteTokens ?? 0;
  if (res.pricingKnown === undefined) return;
  total.costUsdMicros = BigInt(total.costUsdMicros ?? 0) + BigInt(res.costUsdMicros ?? 0);
  total.pricingKnown = (total.pricingKnown ?? true) && res.pricingKnown;
}

/** Fold usage carried as a snapshot (a checkpoint or suspended state) into the totals. */
export function addStepUsage(total: UsageTotal, usage: StepUsage | undefined): void {
  if (usage === undefined) return;
  addUsage(total, { ...usage, text: '' });
}

/** JSON-safe snapshot of the totals (bigint cost becomes a number; unset fields stay absent). */
export function toStepUsage(total: UsageTotal): StepUsage {
  const { model, provider, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = total;
  const usage: StepUsage = {
    model,
    provider,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
  // int64 micros are far below 2^53, and bigint cannot be JSON-serialised.
  if (total.costUsdMicros !== undefined) usage.costUsdMicros = Number(total.costUsdMicros);
  if (total.pricingKnown !== undefined) usage.pricingKnown = total.pricingKnown;
  if (total.costEstimated) usage.costEstimated = true;
  if (total.fallbackFrom) usage.fallbackFrom = total.fallbackFrom;
  return usage;
}

/** Whether any call has been folded into the totals (tokens or cost). */
export function hasUsage(total: UsageTotal): boolean {
  return total.inputTokens > 0 || total.outputTokens > 0 || spentMicros(total) > BigInt(0);
}

/** Zeroed totals for the calls one activity attempt makes itself (excludes carried-over usage). */
export function newUsageTotal(): UsageTotal {
  return emptyUsage();
}

/** Totals seeded from the usage a suspended step carried; zeroed for a fresh or pre-usage state. */
export function fromStepUsage(usage: StepUsage | undefined): UsageTotal {
  const total = emptyUsage();
  if (usage === undefined) return total;
  Object.assign(total, usage);
  if (usage.costUsdMicros !== undefined) total.costUsdMicros = BigInt(usage.costUsdMicros);
  return total;
}

/** Micro-dollars the totals' priced and estimated calls cost. */
export function spentMicros(total: UsageTotal): bigint {
  return BigInt(total.costUsdMicros ?? 0);
}
