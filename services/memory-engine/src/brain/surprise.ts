/** Surprise rule: a failure of a call kind that usually succeeds. Pure; no I/O. */
import type { BaseRate, OutcomeRecord } from './base-rates.js';
import { ladder } from './keys.js';
import { SURPRISE_SUCCESS_RATE } from './thresholds.js';

/**
 * Whether an outcome is a surprise. Looks up the most detailed call kind with a base rate
 * (shape, subcommand, program, tool) and compares. A failure (error or blocked) is a surprise
 * when that kind succeeded at least 70% of the time. A success is never one, and with no base
 * rate at any level (cold start) nothing is.
 * @param outcome - the outcome to judge.
 * @param history - base rates from before the outcome, from baseRates().
 * @returns true when the outcome is a surprise.
 */
export function isSurprise(
  outcome: OutcomeRecord,
  history: ReadonlyMap<string, BaseRate>,
): boolean {
  if (outcome.status === 'ok') return false;
  for (const key of ladder(outcome.callShape)) {
    const rate = history.get(key);
    if (rate !== undefined) return rate.successes / rate.observations >= SURPRISE_SUCCESS_RATE;
  }
  return false;
}
