/** Base rates per call kind over a recent window. Pure arithmetic; no I/O. */
import { ladder, levelOf } from './keys.js';
import type { CallShape, KeyLevel } from './keys.js';
import { BASE_RATE_WINDOW_DAYS, DEFAULT_THRESHOLDS, MS_PER_DAY } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

/** One recorded tool call result, as the brain reads it from a tool.outcome event. */
export interface OutcomeRecord {
  readonly callShape: CallShape;
  readonly status: 'ok' | 'error' | 'blocked';
  readonly occurredAt: Date;
  readonly durationMs?: number | undefined;
  readonly resultBytes?: number | undefined;
}

/** Base rate of one call kind; mirrors a brain.base_rate row without the user. */
export interface BaseRate {
  readonly keyLevel: KeyLevel;
  readonly key: string;
  readonly windowStart: Date;
  readonly observations: number;
  readonly successes: number;
  readonly durationMsP50?: number | undefined;
  readonly resultBytesP50?: number | undefined;
}

interface Acc {
  observations: number;
  successes: number;
  durations: number[];
  sizes: number[];
}

const PAIR = 2;

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / PAIR);
  const value =
    sorted.length % PAIR === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / PAIR;
  return Math.round(value);
}

function add(acc: Acc, o: OutcomeRecord): void {
  acc.observations += 1;
  if (o.status === 'ok') acc.successes += 1;
  if (o.durationMs !== undefined) acc.durations.push(o.durationMs);
  if (o.resultBytes !== undefined) acc.sizes.push(o.resultBytes);
}

function accumulate(
  outcomes: readonly OutcomeRecord[],
  windowStart: Date,
  now: Date,
): Map<string, Acc> {
  const accs = new Map<string, Acc>();
  for (const o of outcomes) {
    if (o.occurredAt <= windowStart || o.occurredAt > now) continue;
    for (const key of ladder(o.callShape)) {
      const acc = accs.get(key) ?? { observations: 0, successes: 0, durations: [], sizes: [] };
      add(acc, o);
      accs.set(key, acc);
    }
  }
  return accs;
}

function toRate(key: string, acc: Acc, windowStart: Date): BaseRate {
  const { observations, successes } = acc;
  const keyLevel = levelOf(key);
  const durationMsP50 = median(acc.durations);
  const resultBytesP50 = median(acc.sizes);
  return { keyLevel, key, windowStart, observations, successes, durationMsP50, resultBytesP50 };
}

/**
 * Base rates per call kind over the last 90 days. Each outcome counts at every level of its key
 * ladder. Kinds with fewer than 3 observations are left out (cold start).
 * @param outcomes - recorded outcomes, any order.
 * @param now - the reference time; outcomes after it are ignored.
 * @param t - the user's thresholds (default: the starting values).
 * @returns base rates keyed by call-kind key.
 */
export function baseRates(
  outcomes: readonly OutcomeRecord[],
  now: Date,
  t: Thresholds = DEFAULT_THRESHOLDS,
): ReadonlyMap<string, BaseRate> {
  const windowStart = new Date(now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const out = new Map<string, BaseRate>();
  for (const [key, acc] of accumulate(outcomes, windowStart, now)) {
    if (acc.observations >= t.baseRateMinObservations) out.set(key, toRate(key, acc, windowStart));
  }
  return out;
}
