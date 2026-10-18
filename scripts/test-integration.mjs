#!/usr/bin/env node
/**
 * Root integration-test runner: migrates DATABASE_URL, runs every package's tests with
 * skip guards forced off, runs policy-guard's and computer-runtime's Rust DB tests, then asserts nothing was skipped.
 * Usage: DATABASE_URL=postgres://... SHARED_FILES_S3_ENDPOINT=... SHARED_FILES_S3_ACCESS_KEY=...
 * SHARED_FILES_S3_SECRET_KEY=... pnpm test:integration
 */
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { run as assertNoSkipped } from './assert-no-skipped-tests.mjs';
import { preferRustup } from './rustup-path.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const reportDir = join(root, 'test-results');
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
 * Run the whole integration flow.
 * @returns {number} process exit code.
 */
export function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL must be set (see README "Integration tests").');
    return 1;
  }
  const missingS3 = S3_VARS.filter((name) => !process.env[name]);
  if (missingS3.length > 0) {
    console.error(
      `${missingS3.join(', ')} must be set to a MinIO with the magnet-shared bucket (see README "Integration tests").`,
    );
    return 1;
  }
  preferRustup();
  const env = {
    ...process.env,
    REQUIRE_INTEGRATION_SERVICES: '1',
    TEMPORAL_TEST_SERVER: process.env.TEMPORAL_TEST_SERVER || '1',
    VITEST_REPORT_DIR: reportDir,
  };
  rmSync(reportDir, { recursive: true, force: true });
  mkdirSync(reportDir, { recursive: true });
  if (exec('pnpm', ['db:migrate'], env) !== 0) return 1;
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
  const cargo = exec(
    'cargo',
    ['test', '--no-fail-fast', '-p', 'policy-guard', '-p', 'computer-runtime'],
    env,
  );
  const skipped = assertNoSkipped([reportDir]);
  return vitest || cargo || skipped ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
