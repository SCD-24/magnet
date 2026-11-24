const MICROS_PER_USD = 1_000_000;
const MICRO_DIGITS = 6;
const MIN_DECIMALS = 2;
const SHAPE = /^\d+(\.\d{1,6})?$/;

/**
 * Formats micro-dollars as a dollar amount with at least two decimals ("$5.00", "$0.000001").
 * @param micros - amount in micro-dollars; null means no limit.
 * @returns the text, or "No limit" for null.
 */
export function formatUsd(micros: number | null): string {
  if (micros === null) return 'No limit';
  const whole = Math.floor(micros / MICROS_PER_USD);
  const frac = String(micros % MICROS_PER_USD)
    .padStart(MICRO_DIGITS, '0')
    .replace(/0+$/, '')
    .padEnd(MIN_DECIMALS, '0');
  return `$${whole}.${frac}`;
}

/**
 * Text for an input holding a limit in dollars ("5", "0.25").
 * @param micros - amount in micro-dollars.
 * @returns the dollars without a currency sign or trailing zeros.
 */
export function usdInput(micros: number): string {
  return formatUsd(micros)
    .slice(1)
    .replace(/\.00$/, '')
    .replace(/(\.\d*?)0+$/, '$1');
}

/** A parsed limit: micro-dollars, or an error message. */
export type ParsedUsd = { micros: number } | { error: string };

/**
 * Parses a dollar amount typed by the user into micro-dollars with integer arithmetic.
 * @param text - the input text; whole dollars with up to six decimals, no sign or currency.
 * @returns micro-dollars (a positive safe integer) or an error message.
 */
export function parseUsd(text: string): ParsedUsd {
  const value = text.trim();
  if (value === '') return { error: 'Enter an amount in dollars, or choose No limit.' };
  if (!SHAPE.test(value)) {
    return { error: 'Use a number of dollars with up to 6 decimals, like 5 or 2.50.' };
  }
  const [whole, frac = ''] = value.split('.');
  const micros = Number(whole) * MICROS_PER_USD + Number(frac.padEnd(MICRO_DIGITS, '0'));
  if (micros <= 0) return { error: 'The limit must be more than $0. Choose No limit instead.' };
  if (!Number.isSafeInteger(micros)) return { error: 'That amount is too large.' };
  return { micros };
}
