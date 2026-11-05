#!/usr/bin/env node
/**
 * Root test entrypoint.
 * Without arguments: the unit run. Runs every workspace package's `test` script in parallel, then
 * `cargo test --workspace`, with the service variables stripped and VITEST_SUITE=unit, so no
 * `*.db.test.ts` / `*.temporal.test.ts` suite runs (those belong to `pnpm test:integration`).
 * With test-file arguments (repo-relative): runs each owning package's `test` script scoped to
 * its files, so `pnpm test -- path/to/x.test.ts` works. A package whose files include an
 * integration suite runs with VITEST_SUITE=integration and DATABASE_URL pointed at the derived
 * `<name>_test` database (created and migrated first).
 * TEST_MAX_WORKERS (a count or a share of the cores, default 25%) caps Jest and Vitest workers;
 * the unit run also tests one package at a time and caps cargo's build jobs and test threads to it.
 */
/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preferRustup } from './rustup-path.mjs';
import { prepareTestEnv } from './test-db.mjs';

/** Suffixes of the service-backed Vitest suites (see INTEGRATION_TEST_GLOBS in vitest.shared.ts). */
const INTEGRATION_SUFFIXES = ['.db.test.ts', '.temporal.test.ts'];
/** Service variables removed from the unit run's environment. */
const SERVICE_VARS = [
  'DATABASE_URL',
  'TEMPORAL_TEST_SERVER',
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
  'MINIO_ROOT_USER',
  'MINIO_ROOT_PASSWORD',
  'MINIO_PLATFORM_API_PASSWORD',
  'MINIO_AGENT_WORKER_PASSWORD',
  'MINIO_COMPUTER_RUNTIME_PASSWORD',
  'MINIO_MC_IMAGE',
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

/**
 * Environment of an integration run: the caller's, with DATABASE_URL replaced by the derived,
 * migrated `<name>_test` database so no suite touches the database in DATABASE_URL.
 * @returns {NodeJS.ProcessEnv | undefined} environment, or undefined when the test database could not be prepared.
 */
function integrationEnv() {
  const prepared = prepareTestEnv({ ...process.env, VITEST_SUITE: 'integration' }, root);
  return prepared.ok ? prepared.env : undefined;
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

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
/** argv index of the first user argument (after node and the script path). */
const FIRST_ARG_INDEX = 2;
/** Length of the `tests/` prefix and the `.rs` suffix stripped to name a Rust test target. */
const TESTS_PREFIX_LEN = 'tests/'.length;
const RS_SUFFIX_LEN = '.rs'.length;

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

/** Playwright specs (repo-relative); the web-app's jest `test` script does not match them. */
const PLAYWRIGHT_SPEC = /^apps\/web-app\/e2e\/.+\.spec\.ts$/;
/** Package script for Playwright specs: the shard runner, which never reuses a running server. */
const E2E_SCRIPT = 'test:e2e:shards';
/**
 * E2E_PORT_BASE when the caller does not set it. 47300-47305 (the default two shards plus visual)
 * lie outside 4000-4111, and no service in deploy/services.yaml listens there.
 */
const E2E_PORT_BASE_DEFAULT = '47300';

/**
 * Group files by owning package directory and the package script that runs them: Playwright
 * specs go to `test:e2e:shards`, everything else to `test`.
 * @param {string[]} list - repo-relative test files.
 * @returns {{dir: string, script: string, files: string[]}[]} one entry per package and script,
 *   with package-relative files.
 */
export function groupByRunner(list) {
  const groups = new Map();
  for (const file of list) {
    const dir = packageDirOf(file);
    const script = PLAYWRIGHT_SPEC.test(file) ? E2E_SCRIPT : 'test';
    const key = `${script}\0${dir}`;
    const group = groups.get(key) ?? { dir, script, files: [] };
    group.files.push(relative(dir, resolve(root, file)));
    groups.set(key, group);
  }
  return [...groups.values()];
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

/**
 * Environment of an E2E run: the caller's values, with E2E_PORT_BASE defaulted when unset or empty.
 * @param {NodeJS.ProcessEnv} env - base environment.
 * @returns {NodeJS.ProcessEnv} environment with E2E_PORT_BASE set.
 */
export function e2eEnv(env) {
  return { ...env, E2E_PORT_BASE: env.E2E_PORT_BASE || E2E_PORT_BASE_DEFAULT };
}

/**
 * Run the given test files, or the whole unit run when there are none.
 * @param {string[]} files - repo-relative test files.
 * @returns {number} exit status.
 */
function main(files) {
  if (files.length === 0) return runAll();
  let status = 0;
  const rustFiles = files.filter((file) => file.endsWith('.rs') && crateDirOf(file));
  for (const file of rustFiles) {
    status = cargoTest(crateDirOf(file) ?? root, file) || status;
  }
  const jsFiles = files.filter((file) => !rustFiles.includes(file));
  for (const { dir, script, files: scoped } of groupByRunner(jsFiles)) {
    const integration = scoped.some((f) => INTEGRATION_SUFFIXES.some((s) => f.endsWith(s)));
    const env = integration ? integrationEnv() : unitEnv();
    if (!env) {
      status = 1;
      continue;
    }
    const runEnv = script === E2E_SCRIPT ? e2eEnv(env) : env;
    status = pnpm(['run', script, ...scoped], dir, runEnv) || status;
  }
  return status;
}

/**
 * Whether the module at `moduleUrl` is the process entry script. Compares real paths: Node
 * resolves symlinks in `import.meta.url` but not in `process.argv[1]`, so a symlinked checkout
 * would otherwise skip the run and exit 0.
 * @param {string | undefined} argvPath - process.argv[1].
 * @param {string} moduleUrl - the module's import.meta.url.
 * @returns {boolean} true when both name the same file.
 */
export function isEntry(argvPath, moduleUrl) {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  preferRustup();
  process.exit(main(process.argv.slice(FIRST_ARG_INDEX).filter((arg) => arg !== '--')));
}
