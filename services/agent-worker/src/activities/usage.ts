import type { StepModelUsage, StepUsage } from '@magnet/runtime-contracts';
import { callLogFromUsage, callLogUsageFields, mergeCallLogs, type CallLog } from './call-log.js';
import type { GenerateResult } from './step.js';

export interface UsageTotal extends Omit<GenerateResult, 'text'>, CallLog {
  provider: string;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  calls: number;
  byModel: StepModelUsage[];
}

export type StepOutcome = GenerateResult & { calls?: number; byModel?: StepModelUsage[] };

export function emptyUsage(): UsageTotal {
  return {
    model: '',
    provider: '',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    calls: 0,
    byModel: [],
    callLog: [],
    callLogDropped: 0,
  };
}

export function modelUsageOf(res: GenerateResult, calls: number): StepModelUsage {
  const entry: StepModelUsage = {
    provider: res.provider ?? '',
    model: res.model,
    calls,
    inputTokens: res.inputTokens,
    outputTokens: res.outputTokens,
    cacheReadTokens: res.cacheReadTokens ?? 0,
    cacheWriteTokens: res.cacheWriteTokens ?? 0,
  };
  if (res.pricingKnown !== undefined) {
    entry.costUsdMicros = Number(res.costUsdMicros ?? 0);
    entry.pricingKnown = res.pricingKnown;
  }
  return entry;
}

function mergeEntry(total: UsageTotal, add: StepModelUsage): void {
  const found = total.byModel.find((e) => e.provider === add.provider && e.model === add.model);
  if (found === undefined) {
    total.byModel.push({ ...add });
    return;
  }
  found.calls += add.calls;
  found.inputTokens += add.inputTokens;
  found.outputTokens += add.outputTokens;
  found.cacheReadTokens += add.cacheReadTokens;
  found.cacheWriteTokens += add.cacheWriteTokens;
  if (add.pricingKnown === undefined) return;
  found.costUsdMicros = (found.costUsdMicros ?? 0) + (add.costUsdMicros ?? 0);
  found.pricingKnown = (found.pricingKnown ?? true) && add.pricingKnown;
}

function foldTotals(total: UsageTotal, res: GenerateResult): void {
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

export function addUsage(total: UsageTotal, res: GenerateResult): void {
  foldTotals(total, res);
  total.calls += 1;
  mergeEntry(total, modelUsageOf(res, 1));
}

export function addStepUsage(total: UsageTotal, usage: StepUsage | undefined): void {
  if (usage === undefined) return;
  const { byModel, calls, ...aggregate } = usage;
  foldTotals(total, { ...aggregate, text: '' });
  Object.assign(total, mergeCallLogs(total, callLogFromUsage(usage)));
  if (byModel === undefined) {
    const legacyCalls = calls ?? 1;
    total.calls += legacyCalls;
    mergeEntry(total, modelUsageOf({ ...aggregate, text: '' }, legacyCalls));
    return;
  }
  total.calls += calls ?? byModel.reduce((sum, e) => sum + e.calls, 0);
  for (const entry of byModel) mergeEntry(total, entry);
}

export function toStepUsage(total: UsageTotal): StepUsage {
  const { model, provider, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = total;
  const usage: StepUsage = {
    model,
    provider,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    calls: total.calls,
    byModel: total.byModel.map((e) => ({ ...e })),
    ...callLogUsageFields(total),
  };
  if (total.costUsdMicros !== undefined) usage.costUsdMicros = Number(total.costUsdMicros);
  if (total.pricingKnown !== undefined) usage.pricingKnown = total.pricingKnown;
  if (total.costEstimated) usage.costEstimated = true;
  if (total.fallbackFrom) usage.fallbackFrom = total.fallbackFrom;
  return usage;
}

export function hasUsage(total: UsageTotal): boolean {
  return total.inputTokens > 0 || total.outputTokens > 0 || spentMicros(total) > BigInt(0);
}

export function fromStepUsage(usage: StepUsage | undefined): UsageTotal {
  const total = emptyUsage();
  addStepUsage(total, usage);
  return total;
}

export function spentMicros(total: UsageTotal): bigint {
  return BigInt(total.costUsdMicros ?? 0);
}
