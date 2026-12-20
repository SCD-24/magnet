import type { StepCallLogEntry, StepUsage } from '@magnet/runtime-contracts';
import type { GenerateResult } from './step.js';

export const MAX_CALL_LOG_ENTRIES = 101;

export const WRAP_UP_ROUND = -1;

export interface CallLog {
  callLog: StepCallLogEntry[];
  callLogDropped: number;
}

export function emptyCallLog(): CallLog {
  return { callLog: [], callLogDropped: 0 };
}

export function callEntryOf(
  res: GenerateResult,
  round: number,
  at: number,
  durationMs: number,
): StepCallLogEntry {
  const entry: StepCallLogEntry = {
    round,
    provider: res.provider ?? '',
    model: res.model,
    inputTokens: res.inputTokens,
    cacheReadTokens: res.cacheReadTokens ?? 0,
    cacheWriteTokens: res.cacheWriteTokens ?? 0,
    outputTokens: res.outputTokens,
    pricingKnown: res.pricingKnown ?? false,
    at,
    durationMs,
  };
  if (res.pricingKnown !== undefined) entry.costUsdMicros = Number(res.costUsdMicros ?? 0);
  if (res.stopReason) entry.stopReason = res.stopReason;
  return entry;
}

export function appendCall(log: CallLog, entry: StepCallLogEntry): void {
  if (log.callLog.length >= MAX_CALL_LOG_ENTRIES) {
    log.callLogDropped += 1;
    return;
  }
  log.callLog.push(entry);
}

function callKey(entry: StepCallLogEntry): string {
  return `${entry.round}:${entry.at}`;
}

export function mergeCallLogs(base: CallLog, other: CallLog): CallLog {
  const seen = new Set(base.callLog.map(callKey));
  const fresh = other.callLog.filter((e) => !seen.has(callKey(e)));
  const all = [...base.callLog, ...fresh];
  const kept = all.slice(0, MAX_CALL_LOG_ENTRIES);
  const cut = all.length - kept.length;
  return {
    callLog: kept,
    callLogDropped: Math.max(base.callLogDropped, other.callLogDropped) + cut,
  };
}

export function callLogFromUsage(usage: StepUsage): CallLog {
  return {
    callLog: (usage.callLog ?? []).map((e) => ({ ...e })),
    callLogDropped: usage.callLogDropped ?? 0,
  };
}

export function callLogUsageFields(log: CallLog): Pick<StepUsage, 'callLog' | 'callLogDropped'> {
  const fields: Pick<StepUsage, 'callLog' | 'callLogDropped'> = {};
  if (log.callLog.length > 0) fields.callLog = log.callLog.map((e) => ({ ...e }));
  if (log.callLogDropped > 0) fields.callLogDropped = log.callLogDropped;
  return fields;
}
