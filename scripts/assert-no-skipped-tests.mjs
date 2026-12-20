#!/usr/bin/env node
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

function testsOf(report) {
  return (report?.testResults ?? []).flatMap((file) => file.assertionResults ?? []);
}

export function findNotPassed(report) {
  const tests = testsOf(report);
  return {
    total: tests.length,
    notPassed: tests.filter((t) => t.status !== PASSED).map((t) => t.fullName),
  };
}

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

export function parseCargoCounts(output) {
  const sum = { passed: 0, ignored: 0, failed: 0 };
  for (const match of String(output).matchAll(CARGO_RESULT)) {
    sum.passed += Number(match[1]);
    sum.failed += Number(match[2]);
    sum.ignored += Number(match[3]);
  }
  return sum;
}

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
