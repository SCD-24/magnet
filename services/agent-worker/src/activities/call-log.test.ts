import { stepStateSchema, stepUsageSchema, type StepCallLogEntry } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { MAX_AGENT_MAX_TOOL_ROUNDS } from '../config.js';
import {
  MAX_CALL_LOG_ENTRIES,
  appendCall,
  callEntryOf,
  callLogFromUsage,
  emptyCallLog,
  mergeCallLogs,
  type CallLog,
} from './call-log.js';
import { addStepUsage, addUsage, emptyUsage, fromStepUsage, toStepUsage } from './usage.js';

const START_MS = 1_760_000_000_000;
const STEP_MS = 2_000;
/**
 * Temporal's default warning threshold for one payload (512 KiB). A step's usage, call log
 * included, travels in heartbeat details and in a suspended step's state, both Temporal payloads.
 */
const TEMPORAL_PAYLOAD_WARN_BYTES = 512 * 1024;

function entry(round: number): StepCallLogEntry {
  return {
    round,
    provider: 'anthropic',
    model: 'claude-sonnet-4-5-20250929',
    inputTokens: 12_345,
    cacheReadTokens: 10_000,
    cacheWriteTokens: 1_500,
    outputTokens: 678,
    costUsdMicros: 123_456,
    pricingKnown: true,
    stopReason: 'tool_use',
    at: START_MS + round * STEP_MS,
    durationMs: 1_234,
  };
}

function logOf(count: number): CallLog {
  const log = emptyCallLog();
  for (let i = 0; i < count; i += 1) appendCall(log, entry(i));
  return log;
}

describe('call log', () => {
  it('keeps the first MAX_CALL_LOG_ENTRIES and only counts later calls', () => {
    const log = logOf(MAX_CALL_LOG_ENTRIES + 3);
    expect(log.callLog).toHaveLength(MAX_CALL_LOG_ENTRIES);
    expect(log.callLog[0]?.round).toBe(0);
    expect(log.callLog.at(-1)?.round).toBe(MAX_CALL_LOG_ENTRIES - 1);
    expect(log.callLogDropped).toBe(3);
  });

  it('keeps every call of a step at the maximum round cap plus its wrap-up', () => {
    const log = logOf(MAX_AGENT_MAX_TOOL_ROUNDS + 1);
    expect(log.callLog).toHaveLength(MAX_AGENT_MAX_TOOL_ROUNDS + 1);
    expect(log.callLogDropped).toBe(0);
  });

  it('merges without duplicates and keeps the cap', () => {
    const merged = mergeCallLogs(logOf(3), logOf(5));
    expect(merged.callLog.map((e) => e.round)).toEqual([0, 1, 2, 3, 4]);
    expect(merged.callLogDropped).toBe(0);
    const full = mergeCallLogs(logOf(MAX_CALL_LOG_ENTRIES), logOf(MAX_CALL_LOG_ENTRIES + 2));
    expect(full.callLog).toHaveLength(MAX_CALL_LOG_ENTRIES);
    expect(full.callLogDropped).toBe(2);
  });

  it('does not log a call twice when a snapshot is folded back into totals', () => {
    const total = emptyUsage();
    addUsage(total, { text: '', model: 'm', inputTokens: 1, outputTokens: 1 });
    appendCall(total, entry(0));
    const snapshot = toStepUsage(total);
    addStepUsage(total, snapshot);
    expect(total.callLog).toHaveLength(1);
    expect(fromStepUsage(snapshot).callLog).toEqual([entry(0)]);
  });

  it('round-trips through StepUsage and omits empty fields', () => {
    expect(toStepUsage(emptyUsage())).not.toHaveProperty('callLog');
    const total = emptyUsage();
    Object.assign(total, logOf(MAX_CALL_LOG_ENTRIES + 1));
    const usage = toStepUsage(total);
    expect(usage.callLogDropped).toBe(1);
    expect(callLogFromUsage(usage)).toEqual(logOf(MAX_CALL_LOG_ENTRIES + 1));
  });

  it('builds an entry from a reply without prompt or reply text', () => {
    const e = callEntryOf(
      {
        text: 'secret',
        model: 'm',
        inputTokens: 5,
        outputTokens: 2,
        costUsdMicros: BigInt(7),
        pricingKnown: true,
        stopReason: 'end_turn',
      },
      -1,
      START_MS,
      40,
    );
    expect(e).toEqual({
      round: -1,
      provider: '',
      model: 'm',
      inputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 2,
      costUsdMicros: 7,
      pricingKnown: true,
      stopReason: 'end_turn',
      at: START_MS,
      durationMs: 40,
    });
    expect(JSON.stringify(e)).not.toContain('secret');
  });

  it('still parses a StepUsage written before the log existed', () => {
    const old = {
      model: 'm',
      provider: 'p',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    expect(stepUsageSchema.safeParse(old).success).toBe(true);
    expect(
      stepUsageSchema.safeParse({ ...old, callLog: [entry(0)], callLogDropped: 2 }).success,
    ).toBe(true);
    expect(
      stepUsageSchema.safeParse({ ...old, callLog: [{ ...entry(0), prompt: 'x' }] }).success,
    ).toBe(false);
  });

  it('keeps a full log with typical totals far under the Temporal payload limit', () => {
    const total = emptyUsage();
    for (let i = 0; i < MAX_CALL_LOG_ENTRIES + 5; i += 1) {
      addUsage(total, {
        text: '',
        model: 'claude-sonnet-4-5-20250929',
        provider: 'anthropic',
        inputTokens: 12_345,
        outputTokens: 678,
        cacheReadTokens: 10_000,
        cacheWriteTokens: 1_500,
        costUsdMicros: 123_456,
        pricingKnown: true,
      });
      appendCall(total, entry(i));
    }
    const state = { messages: [], pending: [], usage: toStepUsage(total) };
    expect(stepStateSchema.safeParse(state).success).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(state));
    expect(bytes).toBeLessThan(TEMPORAL_PAYLOAD_WARN_BYTES);
  });
});
