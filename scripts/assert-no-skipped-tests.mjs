#!/usr/bin/env node
/**
 * Fails when any Vitest JSON report in a directory holds a test that did not pass
 * (skipped, pending, todo or failed), or when there are no reports or no tests.
 * With --allow-none, a missing directory or zero reports is fine (an affected-scoped run may
 * touch no Vitest package); any report that does exist is still checked.
 * Also exports the counts it computes (and cargo's `test result:` parsing) for `pnpm gate`.
 * Usage: node scripts/assert-no-skipped-tests.mjs [--allow-none] <report-dir>
 */
import console from 'node:console';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ARGS_OFFSET = 2;
const ALLOW_NONE = '--allow-none';
const PASSED = 'passed';
const FAILED = 'failed';
const CARGO_RESULT = /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm;

/**
 * List the assertion results of one Vitest JSON report.
 * @param {{testResults?: {assertionResults?: {status: string, fullName: string}[]}[]}} report - parsed report.
 * @returns {{status: string, fullName: string}[]} every test in the report.
 */
function testsOf(report) {
  return (report?.testResults ?? []).flatMap((file) => file.assertionResults ?? []);
}

/**
 * Collect tests that did not pass in one Vitest JSON report.
 * @param {{testResults?: {assertionResults?: {status: string, fullName: string}[]}[]}} report - parsed report.
 * @returns {{total: number, notPassed: string[]}} test count and fullNames of non-passed tests.
 */
export function findNotPassed(report) {
  const tests = testsOf(report);
  return {
    total: tests.length,
    notPassed: tests.filter((t) => t.status !== PASSED).map((t) => t.fullName),
  };
}

/**
 * Count the tests of one Vitest JSON report by outcome. Skipped, todo, pending and any
 * other non-passed, non-failed status count as skipped.
 * @param {{testResults?: {assertionResults?: {status: string, fullName: string}[]}[]}} report - parsed report.
 * @returns {{passed: number, skipped: number, failed: number, notPassed: string[]}} counts and non-passed names.
 */
export function countStatuses(report) {
  const tests = testsOf(report);
  const failed = tests.filter((t) => t.status === FAILED).length;
  const passed = tests.filter((t) => t.status === PASSED).length;
  return {
    passed,
    skipped: tests.length - passed - failed,
    failed,
    notPassed: tests.filter((t) => t.status !== PASSED).map((t) => t.fullName),
  };
}

/**
 * Sum the counts of every *.json report in a directory.
 * @param {string} dir - directory holding Vitest JSON reports.
 * @returns {{reports: number, total: number, passed: number, skipped: number, failed: number, offenders: string[]}} totals; offenders are "<file>: <name>" of non-passed tests.
 */
export function summarizeDir(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  const sum = { reports: files.length, total: 0, passed: 0, skipped: 0, failed: 0, offenders: [] };
  for (const file of files) {
    const counts = countStatuses(JSON.parse(readFileSync(join(dir, file), 'utf8')));
    sum.passed += counts.passed;
    sum.skipped += counts.skipped;
    sum.failed += counts.failed;
    sum.total += counts.passed + counts.skipped + counts.failed;
    sum.offenders.push(...counts.notPassed.map((name) => `${file}: ${name}`));
  }
  return sum;
}

/**
 * Sum every `test result:` line of cargo test output (unit, integration and doc tests).
 * @param {string} output - captured cargo test output.
 * @returns {{passed: number, ignored: number, failed: number}} summed counts.
 */
export function parseCargoCounts(output) {
  const sum = { passed: 0, ignored: 0, failed: 0 };
  for (const match of String(output).matchAll(CARGO_RESULT)) {
    sum.passed += Number(match[1]);
    sum.failed += Number(match[2]);
    sum.ignored += Number(match[3]);
  }
  return sum;
}

/**
 * CLI entry: check every *.json report in a directory.
 * @param {string[]} args - CLI arguments after the script name: the report directory and optional --allow-none.
 * @returns {number} process exit code.
 */
export function run(args) {
  const allowNone = args.includes(ALLOW_NONE);
  const dir = args.find((a) => a !== ALLOW_NONE) ?? '';
  const sum = existsSync(dir)
    ? summarizeDir(dir)
    : { reports: 0, total: 0, passed: 0, skipped: 0, failed: 0, offenders: [] };
  if (sum.reports === 0) {
    if (allowNone) {
      console.log('no test reports (allowed)');
      return 0;
    }
    console.error(`no test reports found in ${dir}`);
    return 1;
  }
  if (sum.total === 0) {
    console.error('reports contain no tests');
    return 1;
  }
  if (sum.offenders.length > 0) {
    console.error(`${sum.offenders.length} test(s) did not pass (skipped or failed):`);
    for (const name of sum.offenders) console.error(`  ${name}`);
    return 1;
  }
  console.log(`${sum.total} tests, 0 skipped`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(run(process.argv.slice(ARGS_OFFSET)));
}
