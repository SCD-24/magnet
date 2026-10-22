#!/usr/bin/env node
/**
 * Root test entrypoint.
 * Without arguments: the unit run. Runs every workspace package's `test` script in parallel, then
 * `cargo test --workspace`, with the service variables stripped and VITEST_SUITE=unit, so no
 * `*.db.test.ts` / `*.temporal.test.ts` suite runs (those belong to `pnpm test:integration`).
 * With test-file arguments (repo-relative): runs each owning package's `test` script scoped to
 * its files, so `pnpm test -- path/to/x.test.ts` works. A package whose files include an
 * integration suite runs with VITEST_SUITE=integration and the caller's environment unchanged.
 * TEST_MAX_WORKERS (a count or a share of the cores, default 25%) caps Jest and Vitest workers;
 * the unit run also tests one package at a time and caps cargo's build jobs and test threads to it.
 */
/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { preferRustup } from './rustup-path.mjs';

/** Suffixes of the service-backed Vitest suites (see INTEGRATION_TEST_GLOBS in vitest.shared.ts). */
const INTEGRATION_SUFFIXES = ['.db.test.ts', '.temporal.test.ts'];
/** Service variables removed from the unit run's environment. */
const SERVICE_VARS = [
  'DATABASE_URL',
  'TEMPORAL_TEST_SERVER',
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
  'REQUIRE_INTEGRATION_SERVICES',
];

/**
 * Environment of a unit run: no services, unit suite partition.
 * @returns {NodeJS.ProcessEnv} environment.
 */
function unitEnv() {
  const env = { ...process.env, VITEST_SUITE: 'unit' };
  for (const name of SERVICE_VARS) delete env[name];
  return env;
}

/** Worker cap: a count or a share of the cores (Jest/Vitest syntax). */
const MAX_WORKERS = process.env.TEST_MAX_WORKERS || '25%';
const PERCENT = 100;

/**
 * Resolve the worker cap to a count of at least 1.
 * @param {string} cap - a count, or a percentage of the available cores.
 * @returns {number} worker count.
 */
function workerCount(cap) {
  const value = Number.parseFloat(cap);
  if (!Number.isFinite(value))
    throw new Error(`TEST_MAX_WORKERS must be a count or a percentage, got '${cap}'`);
  const count = cap.endsWith('%')
    ? Math.floor((availableParallelism() * value) / PERCENT)
    : Math.floor(value);
  return Math.max(1, count);
}

/** The cap as a count, validated before any test runs. */
const WORKER_COUNT = String(workerCount(MAX_WORKERS));

/**
 * Cargo variables for the cap, keeping any the caller already set.
 * @param {NodeJS.ProcessEnv} env - base environment.
 * @returns {NodeJS.ProcessEnv} environment with CARGO_BUILD_JOBS and RUST_TEST_THREADS.
 */
function withCargoCap(env) {
  return { CARGO_BUILD_JOBS: WORKER_COUNT, RUST_TEST_THREADS: WORKER_COUNT, ...env };
}

preferRustup();

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
/** argv index of the first user argument (after node and the script path). */
const FIRST_ARG_INDEX = 2;
/** Length of the `tests/` prefix and the `.rs` suffix stripped to name a Rust test target. */
const TESTS_PREFIX_LEN = 'tests/'.length;
const RS_SUFFIX_LEN = '.rs'.length;

const files = process.argv.slice(FIRST_ARG_INDEX).filter((arg) => arg !== '--');

/**
 * Find the nearest directory above a file that holds a package.json.
 * @param {string} file - repo-relative file path.
 * @returns {string} absolute package directory.
 */
function packageDirOf(file) {
  let dir = dirname(resolve(root, file));
  while (dir !== root && !existsSync(join(dir, 'package.json'))) {
    dir = dirname(dir);
  }
  return dir;
}

/**
 * Run pnpm with arguments, inheriting stdio.
 * @param {string[]} args - pnpm arguments.
 * @param {string} cwd - working directory.
 * @param {NodeJS.ProcessEnv} [env] - environment (default: inherited).
 * @returns {number} exit status.
 */
function pnpm(args, cwd, env) {
  return run('pnpm', args, cwd, env);
}

/**
 * Run a command, inheriting stdio.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @param {string} cwd - working directory.
 * @param {NodeJS.ProcessEnv} [env] - environment (default: inherited).
 * @returns {number} exit status.
 */
function run(cmd, args, cwd, env = process.env) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', env });
  return result.status ?? 1;
}

/**
 * Group files by owning package directory.
 * @param {string[]} list - repo-relative test files.
 * @returns {Map<string, string[]>} package dir -> package-relative files.
 */
function groupByPackage(list) {
  const groups = new Map();
  for (const file of list) {
    const dir = packageDirOf(file);
    groups.set(dir, [...(groups.get(dir) ?? []), relative(dir, resolve(root, file))]);
  }
  return groups;
}

/**
 * Find the nearest directory above a file that holds a Cargo.toml (a Rust crate).
 * @param {string} file - repo-relative file path.
 * @returns {string | undefined} absolute crate directory, if any.
 */
function crateDirOf(file) {
  let dir = dirname(resolve(root, file));
  while (dir !== root) {
    if (existsSync(join(dir, 'Cargo.toml'))) return dir;
    dir = dirname(dir);
  }
  return undefined;
}

/**
 * Run a Rust test file: `tests/<name>.rs` runs that integration test, any other
 * file runs the crate's whole test suite.
 * @param {string} crateDir - absolute crate directory.
 * @param {string} file - repo-relative test file.
 * @returns {number} exit status.
 */
function cargoTest(crateDir, file) {
  const rel = relative(crateDir, resolve(root, file));
  const target = /^tests\/[^/]+\.rs$/.test(rel)
    ? ['--test', rel.slice(TESTS_PREFIX_LEN, rel.length - RS_SUFFIX_LEN)]
    : [];
  const args = ['test', '--manifest-path', join(crateDir, 'Cargo.toml'), ...target];
  return run('cargo', args, root, withCargoCap(process.env));
}

/**
 * Whole-repo unit run: `pnpm -r test` (one package at a time) then cargo, both without services.
 * Names whichever failed as the last stderr line.
 * @returns {number} exit status.
 */
function runAll() {
  const env = unitEnv();
  const pnpmStatus = pnpm(['-r', '--if-present', '--workspace-concurrency=1', 'test'], root, env);
  const cargoStatus = run('cargo', ['test', '--workspace'], root, withCargoCap(env));
  const failed = [pnpmStatus && 'pnpm -r test', cargoStatus && 'cargo'].filter(Boolean);
  if (failed.length > 0) process.stderr.write(`failed: ${failed.join(', ')}\n`);
  return cargoStatus || pnpmStatus;
}

let status = 0;
if (files.length === 0) {
  status = runAll();
} else {
  const rustFiles = files.filter((file) => file.endsWith('.rs') && crateDirOf(file));
  for (const file of rustFiles) {
    status = cargoTest(crateDirOf(file) ?? root, file) || status;
  }
  const jsFiles = files.filter((file) => !rustFiles.includes(file));
  for (const [dir, scoped] of groupByPackage(jsFiles)) {
    const integration = scoped.some((f) => INTEGRATION_SUFFIXES.some((s) => f.endsWith(s)));
    const env = integration ? { ...process.env, VITEST_SUITE: 'integration' } : unitEnv();
    status = pnpm(['run', 'test', ...scoped], dir, env) || status;
  }
}
process.exit(status);
