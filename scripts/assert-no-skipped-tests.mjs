#!/usr/bin/env node
/**
 * Fails when any Vitest JSON report in a directory holds a test that did not pass
 * (skipped, pending, todo or failed), or when there are no reports or no tests.
 * Usage: node scripts/assert-no-skipped-tests.mjs <report-dir>
 */
import console from 'node:console';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ARGS_OFFSET = 2;
const PASSED = 'passed';

/**
 * Collect tests that did not pass in one Vitest JSON report.
 * @param {{testResults?: {assertionResults?: {status: string, fullName: string}[]}[]}} report - parsed report.
 * @returns {{total: number, notPassed: string[]}} test count and fullNames of non-passed tests.
 */
export function findNotPassed(report) {
  const tests = (report?.testResults ?? []).flatMap((file) => file.assertionResults ?? []);
  return {
    total: tests.length,
    notPassed: tests.filter((t) => t.status !== PASSED).map((t) => t.fullName),
  };
}

/**
 * CLI entry: check every *.json report in a directory.
 * @param {string[]} args - CLI arguments after the script name; args[0] is the report directory.
 * @returns {number} process exit code.
 */
export function run(args) {
  const dir = args[0] ?? '';
  const reports = readdirSync(dir).filter((f) => f.endsWith('.json'));
  if (reports.length === 0) {
    console.error(`no test reports found in ${dir}`);
    return 1;
  }
  let total = 0;
  const offenders = [];
  for (const file of reports) {
    const result = findNotPassed(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    total += result.total;
    offenders.push(...result.notPassed.map((name) => `${file}: ${name}`));
  }
  if (total === 0) {
    console.error('reports contain no tests');
    return 1;
  }
  if (offenders.length > 0) {
    console.error(`${offenders.length} test(s) did not pass (skipped or failed):`);
    for (const name of offenders) console.error(`  ${name}`);
    return 1;
  }
  console.log(`${total} tests, 0 skipped`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(run(process.argv.slice(ARGS_OFFSET)));
}
