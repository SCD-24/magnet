#!/usr/bin/env node
/**
 * Root integration-test runner: migrates DATABASE_URL, runs only the service-backed Vitest suites
 * (`*.db.test.ts`, `*.temporal.test.ts`; VITEST_SUITE=integration) with skip guards forced off,
 * runs policy-guard's and computer-runtime's Rust integration targets, then asserts nothing was skipped.
 * `INTEGRATION_REPORT_DIR` overrides where the Vitest JSON reports go (default `test-results`); `pnpm gate` uses it.
 * Usage: DATABASE_URL=postgres://... SHARED_FILES_S3_ENDPOINT=... SHARED_FILES_S3_ACCESS_KEY=...
 * SHARED_FILES_S3_SECRET_KEY=... pnpm test:integration
 */
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  parseCargoCounts,
  run as assertNoSkipped,
  summarizeDir,
} from './assert-no-skipped-tests.mjs';
import { preferRustup } from './rustup-path.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BUFFER = 1024 * 1024 * 256;
/** Object store of the shared-folder end-to-end tests. */
const S3_VARS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
];

/**
 * Run a command, inheriting stdio.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {number} exit status.
 */
function exec(cmd, args, env) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env });
  return result.status ?? 1;
}

/**
 * Run cargo test, echoing its output while keeping stdout to count `test result:` lines.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {{status: number, counts: {passed: number, ignored: number, failed: number}}} exit status and counts.
 */
function execCargo(env) {
  const result = spawnSync(
    'cargo',
    ['test', '--no-fail-fast', '-p', 'policy-guard', '-p', 'computer-runtime', '--test', '*'],
    {
      cwd: root,
      stdio: ['inherit', 'pipe', 'inherit'],
      env,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
    },
  );
  process.stdout.write(result.stdout ?? '');
  return { status: result.status ?? 1, counts: parseCargoCounts(result.stdout ?? '') };
}

/**
 * Read the vitest counts of a report directory, or zeros when it holds none.
 * @param {string} dir - report directory.
 * @returns {{passed: number, skipped: number, failed: number}} counts.
 */
function vitestCounts(dir) {
  try {
    const { passed, skipped, failed } = summarizeDir(dir);
    return { passed, skipped, failed };
  } catch {
    return { passed: 0, skipped: 0, failed: 0 };
  }
}

/**
 * Check the environment this runner needs.
 * @returns {string | undefined} an error message, or undefined when the environment is complete.
 */
function envProblem() {
  if (!process.env.DATABASE_URL) {
    return 'DATABASE_URL must be set (see README "Integration tests").';
  }
  const missingS3 = S3_VARS.filter((name) => !process.env[name]);
  if (missingS3.length === 0) return undefined;
  return `${missingS3.join(', ')} must be set to a MinIO with the magnet-shared bucket (see README "Integration tests").`;
}

/**
 * Run the whole integration flow and return its summary.
 * @returns {{status: number, summary: {vitest: {passed: number, skipped: number, failed: number}, cargo: {passed: number, ignored: number, failed: number}} | undefined}} exit code and counts (undefined when the environment was incomplete).
 */
export function runIntegration() {
  const problem = envProblem();
  if (problem) {
    console.error(problem);
    return { status: 1, summary: undefined };
  }
  preferRustup();
  const reportDir = resolve(root, process.env.INTEGRATION_REPORT_DIR || 'test-results');
  const env = {
    ...process.env,
    REQUIRE_INTEGRATION_SERVICES: '1',
    TEMPORAL_TEST_SERVER: process.env.TEMPORAL_TEST_SERVER || '1',
    VITEST_REPORT_DIR: reportDir,
    VITEST_SUITE: 'integration',
  };
  rmSync(reportDir, { recursive: true, force: true });
  mkdirSync(reportDir, { recursive: true });
  if (exec('pnpm', ['db:migrate'], env) !== 0) return { status: 1, summary: undefined };
  const vitest = exec(
    'pnpm',
    [
      '--workspace-concurrency=1',
      // Run every package even after one fails, so one failing package can't hide the rest.
      '--no-bail',
      '--filter',
      './packages/*',
      '--filter',
      './services/*',
      '--if-present',
      'run',
      'test',
    ],
    env,
  );
  const cargo = execCargo(env);
  const skipped = assertNoSkipped([reportDir]);
  const summary = { vitest: vitestCounts(reportDir), cargo: cargo.counts };
  return { status: vitest || cargo.status || skipped ? 1 : 0, summary };
}

/**
 * Run the whole integration flow.
 * @returns {number} process exit code.
 */
export function main() {
  return runIntegration().status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
