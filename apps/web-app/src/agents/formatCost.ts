const MICROS_PER_USD = 1_000_000;
const CENT = 0.01;
const SMALL_DECIMALS = 4;
const CENT_DECIMALS = 2;
const COST_UNKNOWN = 'Cost unknown';

export function formatCost(micros: number, complete: boolean): string {
  if (!complete && micros === 0) return COST_UNKNOWN;
  const usd = micros / MICROS_PER_USD;
  const digits = usd > 0 && usd < CENT ? SMALL_DECIMALS : CENT_DECIMALS;
  const text = `$${usd.toFixed(digits)}`;
  return complete ? text : `at least ${text}`;
}
