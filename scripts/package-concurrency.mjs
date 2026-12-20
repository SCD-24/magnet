import { availableParallelism } from 'node:os';

export function packageConcurrency(value, { name, fallback, cores = availableParallelism() }) {
  const wanted = value ? Number(value) : fallback;
  if (!Number.isInteger(wanted) || wanted < 1) {
    throw new Error(`${name} must be a positive whole number, got '${String(value)}'`);
  }
  return Math.max(1, Math.min(wanted, cores));
}

export function concurrencyFlag(count) {
  return `--workspace-concurrency=${String(count)}`;
}
