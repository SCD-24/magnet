import type { StepCallLogEntry, StepUsage } from '@magnet/runtime-contracts';
import { MAX_AGENT_MAX_TOOL_ROUNDS } from '../config.js';
import type { GenerateResult } from './step.js';

/**
 * Most per-call entries a step keeps; the first calls are kept and later ones are only counted.
 * Room for every round at the highest AGENT_MAX_TOOL_ROUNDS plus the wrap-up call after it.
 */
export const MAX_CALL_LOG_ENTRIES = MAX_AGENT_MAX_TOOL_ROUNDS + 1;

/** `round` of the wrap-up call, which has no round index. */
export const WRAP_UP_ROUND = -1;

/** A step's per-call usage log: the first calls in order, plus how many later calls were left out. */
export interface CallLog {
  callLog: StepCallLogEntry[];
  callLogDropped: number;
}

/** An empty log. */
export function emptyCallLog(): CallLog {
  return { callLog: [], callLogDropped: 0 };
}

/** One call's usage as a log entry (numbers and short strings only), started at `at` and taking `durationMs`. */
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
  // int64 micros are far below 2^53, and bigint cannot be JSON-serialised.
  if (res.pricingKnown !== undefined) entry.costUsdMicros = Number(res.costUsdMicros ?? 0);
  if (res.stopReason) entry.stopReason = res.stopReason;
  return entry;
}

/** Append one entry, or count it as dropped once the log holds MAX_CALL_LOG_ENTRIES. */
export function appendCall(log: CallLog, entry: StepCallLogEntry): void {
  if (log.callLog.length >= MAX_CALL_LOG_ENTRIES) {
    log.callLogDropped += 1;
    return;
  }
  log.callLog.push(entry);
}

/** Identity of a call: its round and start time, which a replay from a checkpoint repeats exactly. */
function callKey(entry: StepCallLogEntry): string {
  return `${entry.round}:${entry.at}`;
}

/**
 * Union of two logs without duplicates, `base` first, capped at MAX_CALL_LOG_ENTRIES. The dropped
 * count is the larger of the two (both may count the same calls) plus the entries the cap cut here.
 */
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

/** The log a StepUsage carries; empty when it predates the log. */
export function callLogFromUsage(usage: StepUsage): CallLog {
  return {
    callLog: (usage.callLog ?? []).map((e) => ({ ...e })),
    callLogDropped: usage.callLogDropped ?? 0,
  };
}

/** The StepUsage fields for a log; empty parts stay absent so old readers and sizes are unchanged. */
export function callLogUsageFields(log: CallLog): Pick<StepUsage, 'callLog' | 'callLogDropped'> {
  const fields: Pick<StepUsage, 'callLog' | 'callLogDropped'> = {};
  if (log.callLog.length > 0) fields.callLog = log.callLog.map((e) => ({ ...e }));
  if (log.callLogDropped > 0) fields.callLogDropped = log.callLogDropped;
  return fields;
}
