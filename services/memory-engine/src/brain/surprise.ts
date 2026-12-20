import type { BaseRate, OutcomeRecord } from './base-rates.js';
import { ladder } from './keys.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';
import type { Thresholds } from './thresholds.js';

export function isSurprise(
  outcome: OutcomeRecord,
  history: ReadonlyMap<string, BaseRate>,
  t: Thresholds = DEFAULT_THRESHOLDS,
): boolean {
  if (outcome.status === 'ok') return false;
  for (const key of ladder(outcome.callShape)) {
    const rate = history.get(key);
    if (rate !== undefined) return rate.successes / rate.observations >= t.surpriseSuccessRate;
  }
  return false;
}
