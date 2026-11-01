const MICROS_PER_USD = 1_000_000;
const CENT = 0.01;
const SMALL_DECIMALS = 4;
const CENT_DECIMALS = 2;
const COST_UNKNOWN = 'Cost unknown';

/**
 * Text for a cost in micro-dollars: two decimals, four below one cent. "at least" is prefixed
 * when pricing was unknown for some calls, so the figure is only a floor. A floor of zero means
 * no call had a known price, so it reads "Cost unknown" rather than "at least $0.00".
 * @param micros - cost in USD x 1e6.
 * @param complete - false when the cost is only a floor.
 * @returns e.g. `$1.20`, `at least $0.0042` or `Cost unknown`.
 */
export function formatCost(micros: number, complete: boolean): string {
  if (!complete && micros === 0) return COST_UNKNOWN;
  const usd = micros / MICROS_PER_USD;
  const digits = usd > 0 && usd < CENT ? SMALL_DECIMALS : CENT_DECIMALS;
  const text = `$${usd.toFixed(digits)}`;
  return complete ? text : `at least ${text}`;
}
