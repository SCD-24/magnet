// Pure verdict helpers for run-shards.js: listing totals, merged-stats checks, stale-report cleanup.
import { rmSync } from 'node:fs';

/** Reads the final `Total: N tests` line of `playwright test --list`; 0 when absent. */
export function parseListTotal(text) {
  const matches = [...String(text).matchAll(/^\s*Total:\s*(\d+)\s+tests?\b/gm)];
  const last = matches[matches.length - 1];
  return last ? Number(last[1]) : 0;
}

function runFailures(runResults) {
  return runResults.flatMap((r) => [
    ...(r.code !== 0 ? [`${r.name} (exit ${r.code})`] : []),
    ...(r.expected > 0 && r.blobs === 0 ? [`${r.name} (no blob report)`] : []),
  ]);
}

function statsCounts(stats) {
  const passed = stats.expected ?? 0;
  const failed = stats.unexpected ?? 0;
  const flaky = stats.flaky ?? 0;
  const skipped = stats.skipped ?? 0;
  return { passed, failed, flaky, skipped, total: passed + failed + flaky + skipped };
}

function totalsFailure(total, expectedTotal) {
  if (total === 0) return 'zero tests ran';
  return total === expectedTotal ? null : `merged total ${total} != listed ${expectedTotal}`;
}

function totalsLine({ passed, failed, skipped, flaky }, shape) {
  const suffix = shape ? ` (${shape})` : '';
  return `E2E totals: ${passed} passed, ${failed} failed, ${skipped} skipped, ${flaky} flaky${suffix}`;
}

/**
 * Pure verdict: `runResults` is [{name, code, expected, blobs}]. Returns the failure labels and
 * the totals line; no totals are ever produced when the merged stats are missing.
 */
export function summarise(stats, runResults, expectedTotal, shape = '') {
  const failures = runFailures(runResults);
  if (!stats) {
    failures.push('merged report missing');
    return { failures, line: 'E2E totals: unavailable (no merged report was produced)' };
  }
  const counts = statsCounts(stats);
  const problem = totalsFailure(counts.total, expectedTotal);
  if (problem) failures.push(problem);
  return { failures, line: totalsLine(counts, shape) };
}

/** Removes a stale merged JSON report so a failed merge cannot leave old totals behind. */
export function prepareMergeOutput(jsonFile) {
  rmSync(jsonFile, { force: true });
}
