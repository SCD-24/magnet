/**
 * How many workspace packages a test run tests at once (pnpm `--workspace-concurrency`).
 * Bounded: never more than the available cores, and each caller picks its own default and
 * override variable.
 */
import { availableParallelism } from 'node:os';

/**
 * Resolve a package concurrency from its override variable.
 * @param {string | undefined} value - the override (a positive whole number), unset or empty for the default.
 * @param {{name: string, fallback: number, cores?: number}} options - variable name (for the
 *   error), default, and the core count to cap at (default: the available parallelism).
 * @returns {number} packages to test at once: at least 1, at most the cores.
 * @throws {Error} when the override is not a positive whole number.
 */
export function packageConcurrency(value, { name, fallback, cores = availableParallelism() }) {
  const wanted = value ? Number(value) : fallback;
  if (!Number.isInteger(wanted) || wanted < 1) {
    throw new Error(`${name} must be a positive whole number, got '${String(value)}'`);
  }
  return Math.max(1, Math.min(wanted, cores));
}

/**
 * The pnpm flag of a package concurrency.
 * @param {number} count - packages to test at once.
 * @returns {string} `--workspace-concurrency=<count>`.
 */
export function concurrencyFlag(count) {
  return `--workspace-concurrency=${String(count)}`;
}
