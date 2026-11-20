#!/usr/bin/env node
/**
 * Root integration-test runner: creates and migrates the `<name>_test` database derived from
 * DATABASE_URL (never DATABASE_URL's own database), runs only the service-backed Vitest suites
 * (`*.db.test.ts`, `*.temporal.test.ts`; VITEST_SUITE=integration) with skip guards forced off,
 * runs policy-guard's and computer-runtime's Rust integration targets, then asserts nothing was skipped.
 * The Rust targets come from `cargo metadata`; a target with `required-features` (for example
 * computer-runtime's `driver_firecracker`, gated on `firecracker-it`) is skipped with a stderr note unless
 * every feature it needs is listed in `INTEGRATION_CARGO_FEATURES` (comma- or space-separated, e.g.
 * `INTEGRATION_CARGO_FEATURES="firecracker-it"`), in which case it runs with `--features`.
 * `INTEGRATION_REPORT_DIR` overrides where the Vitest JSON reports go (default `test-results`); `pnpm gate` uses it.
 * `INTEGRATION_PART` picks one half so CI can run them as parallel jobs: `vitest` runs only the Vitest suites
 * (and asserts none skipped), `rust` runs only the Rust targets and needs only DATABASE_URL and
 * POLICY_GUARD_DB_PASSWORD (policy-guard's tests log in as magnet_policy_guard); unset runs both.
 * Any other value is an error.
 * `INTEGRATION_PACKAGE_CONCURRENCY` (a positive whole number, never more than the cores) is how many
 * packages run their Vitest suites at once. The default is 1: every package shares the one
 * `<name>_test` database, so raise it only for packages known not to collide there.
 * Usage: DATABASE_URL=postgres://... SHARED_FILES_S3_ENDPOINT=... SHARED_FILES_S3_ACCESS_KEY=...
 * SHARED_FILES_S3_SECRET_KEY=... MINIO_ROOT_USER=... MINIO_ROOT_PASSWORD=... MINIO_*_PASSWORD=... MINIO_MC_IMAGE=... pnpm test:integration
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
import { concurrencyFlag, packageConcurrency } from './package-concurrency.mjs';
import { preferRustup } from './rustup-path.mjs';
import { prepareTestEnv } from './test-db.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BUFFER = 1024 * 1024 * 256;
/** Packages whose Rust integration targets this runner executes. */
const CARGO_PACKAGES = ['policy-guard', 'computer-runtime'];
/** Cargo target kind of an integration test (`tests/*.rs` or a `[[test]]` entry). */
const TEST_KIND = 'test';
/**
 * @typedef {{name: string, kind: string[], 'required-features'?: string[]}} CargoTarget
 * @typedef {{name: string, targets: CargoTarget[]}} CargoPackage
 * @typedef {{packages: CargoPackage[]}} CargoMetadata - the `cargo metadata --no-deps` fields this runner reads.
 * @typedef {{pkg: string, tests: string[], features: string[]}} CargoTestRun - one `cargo test -p pkg --test ...` invocation.
 * @typedef {{pkg: string, target: string, features: string[]}} CargoSkippedTarget - a gated target whose features are off.
 * @typedef {{runs: CargoTestRun[], skipped: CargoSkippedTarget[], missing: string[], unknownFeatures: string[]}} CargoTestSelection
 */
/** Packages tested at once unless INTEGRATION_PACKAGE_CONCURRENCY says otherwise (one shared database). */
const DEFAULT_PACKAGE_CONCURRENCY = 1;
/** Values of INTEGRATION_PART; unset runs every part. */
const PARTS = ['vitest', 'rust'];
/** Object store of the shared-folder end-to-end tests. */
const S3_VARS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
];
/** MinIO root credentials, per-service passwords and the mc image of the scoped-user tests. */
const MINIO_VARS = [
  'MINIO_ROOT_USER',
  'MINIO_ROOT_PASSWORD',
  'MINIO_PLATFORM_API_PASSWORD',
  'MINIO_AGENT_WORKER_PASSWORD',
  'MINIO_COMPUTER_RUNTIME_PASSWORD',
  'MINIO_MEMORY_ENGINE_PASSWORD',
  'MINIO_MC_IMAGE',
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
 * Pick the integration-test targets to run, per package, from `cargo metadata --no-deps` output.
 * Only targets whose `kind` includes `test` count; one whose `required-features` are not all in
 * `enabledFeatures` is reported in `skipped` instead of run. Cargo applies `--test` to every `-p`
 * at once and rejects a name missing from any of them, so the result is one run per package.
 * A package that is absent from the metadata or has no runnable test target is listed in
 * `missing`, and an enabled feature that no selected target requires in `unknownFeatures`; both
 * mean the runner would silently test less than asked, so the caller fails on them.
 * @param {CargoMetadata} metadata - parsed `cargo metadata --no-deps --format-version 1` JSON.
 * @param {string[]} packages - package names to select, in the order their runs should happen.
 * @param {string[]} enabledFeatures - features that may be enabled with `--features`.
 * @returns {CargoTestSelection} runs (with the features each needs), skipped targets, packages without a run and unknown features.
 */
export function selectCargoTests(metadata, packages, enabledFeatures) {
  const enabled = new Set(enabledFeatures);
  const known = new Set();
  const runs = [];
  const skipped = [];
  const missing = [];
  for (const pkg of packages) {
    const found = metadata.packages.find((candidate) => candidate.name === pkg);
    const picked = selectPackageTests(pkg, found?.targets ?? [], enabled, known);
    skipped.push(...picked.skipped);
    if (picked.run.tests.length > 0) runs.push(picked.run);
    else missing.push(pkg);
  }
  const unknownFeatures = enabledFeatures.filter((feature) => !known.has(feature));
  return { runs, skipped, missing, unknownFeatures };
}

/**
 * Split one package's targets into its run and its skipped gated targets.
 * @param {string} pkg - package name.
 * @param {CargoTarget[]} targets - the package's cargo targets.
 * @param {Set<string>} enabled - enabled features.
 * @param {Set<string>} known - receives every feature some test target requires.
 * @returns {{run: CargoTestRun, skipped: CargoSkippedTarget[]}} the run (maybe empty) and skips.
 */
function selectPackageTests(pkg, targets, enabled, known) {
  const run = { pkg, tests: [], features: [] };
  const skipped = [];
  for (const target of targets) {
    if (!target.kind.includes(TEST_KIND)) continue;
    const required = target['required-features'] ?? [];
    required.forEach((feature) => known.add(feature));
    if (required.some((feature) => !enabled.has(feature))) {
      skipped.push({ pkg, target: target.name, features: required });
      continue;
    }
    run.tests.push(target.name);
    run.features.push(...required.filter((feature) => !run.features.includes(feature)));
  }
  return { run, skipped };
}

/**
 * Explain why a selection must not run: packages without a run or unknown enabled features.
 * @param {CargoTestSelection} selection - what selectCargoTests picked.
 * @returns {string[]} one message per problem; empty when the selection is complete.
 */
export function cargoSelectionProblems(selection) {
  const problems = [];
  if (selection.missing.length > 0) {
    problems.push(`no Rust integration test targets found for: ${selection.missing.join(', ')}`);
  }
  if (selection.unknownFeatures.length > 0) {
    problems.push(
      `INTEGRATION_CARGO_FEATURES names features no integration target requires: ${selection.unknownFeatures.join(', ')}`,
    );
  }
  return problems;
}

/**
 * Features named by `INTEGRATION_CARGO_FEATURES` (comma- or space-separated).
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {string[]} feature names, empty when unset.
 */
function enabledCargoFeatures(env) {
  return (env.INTEGRATION_CARGO_FEATURES ?? '').split(/[\s,]+/).filter(Boolean);
}

/**
 * Read the workspace's `cargo metadata --no-deps`.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {CargoMetadata | undefined} parsed metadata, or undefined (after logging) when cargo failed.
 */
function readCargoMetadata(env) {
  const result = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
    cwd: root,
    stdio: ['inherit', 'pipe', 'inherit'],
    env,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  if (result.status !== 0) {
    console.error(`cargo metadata failed with status ${String(result.status ?? 1)}`);
    return undefined;
  }
  return JSON.parse(result.stdout);
}

/**
 * Build the `cargo test` argument list of one package's run.
 * @param {CargoTestRun} run - package, its test targets and the features they need.
 * @returns {string[]} cargo arguments.
 */
function cargoTestArgs(run) {
  const args = ['test', '--no-fail-fast', '-p', run.pkg];
  if (run.features.length > 0) args.push('--features', run.features.join(','));
  for (const test of run.tests) args.push('--test', test);
  return args;
}

/**
 * Run one package's cargo tests, echoing the output while keeping stdout to count `test result:` lines.
 * @param {CargoTestRun} run - package and test targets.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {{status: number, counts: {passed: number, ignored: number, failed: number}}} exit status and counts.
 */
function execCargoRun(run, env) {
  const result = spawnSync('cargo', cargoTestArgs(run), {
    cwd: root,
    stdio: ['inherit', 'pipe', 'inherit'],
    env,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  });
  process.stdout.write(result.stdout ?? '');
  return { status: result.status ?? 1, counts: parseCargoCounts(result.stdout ?? '') };
}

/**
 * Run the Rust integration targets of every package in CARGO_PACKAGES, one cargo invocation per
 * package, skipping (and noting on stderr) targets whose required features are not enabled.
 * Fails instead of passing silently when a package yields no run, when an enabled feature is
 * unknown, or when the runs together executed no test.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {{status: number, counts: {passed: number, ignored: number, failed: number}}} exit status (non-zero when any run failed) and summed counts.
 */
function execCargo(env) {
  const counts = { passed: 0, ignored: 0, failed: 0 };
  const metadata = readCargoMetadata(env);
  if (!metadata) return { status: 1, counts };
  const selection = selectCargoTests(metadata, CARGO_PACKAGES, enabledCargoFeatures(env));
  const problems = cargoSelectionProblems(selection);
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) return { status: 1, counts };
  for (const skip of selection.skipped) {
    console.error(
      `skipping ${skip.pkg}/${skip.target}: needs feature(s) ${skip.features.join(', ')}`,
    );
  }
  const outcome = execCargoRuns(selection.runs, env);
  if (outcome.counts.passed + outcome.counts.failed + outcome.counts.ignored === 0) {
    console.error('cargo ran no integration tests');
    return { status: 1, counts: outcome.counts };
  }
  return outcome;
}

/**
 * Run every package's cargo tests in order, folding statuses and summing counts.
 * @param {CargoTestRun[]} runs - one run per package.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {{status: number, counts: {passed: number, ignored: number, failed: number}}} non-zero status when any run failed; summed counts.
 */
function execCargoRuns(runs, env) {
  const counts = { passed: 0, ignored: 0, failed: 0 };
  let status = 0;
  for (const run of runs) {
    const result = execCargoRun(run, env);
    status ||= result.status;
    counts.passed += result.counts.passed;
    counts.ignored += result.counts.ignored;
    counts.failed += result.counts.failed;
  }
  return { status, counts };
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
 * Parse INTEGRATION_PART into the parts to run.
 * @param {string | undefined} value - INTEGRATION_PART.
 * @returns {{vitest: boolean, rust: boolean} | undefined} parts to run, or undefined for an invalid value.
 */
function selectParts(value) {
  if (value === undefined) return { vitest: true, rust: true };
  if (!PARTS.includes(value)) return undefined;
  return { vitest: value === 'vitest', rust: value === 'rust' };
}

/**
 * Check the environment this runner needs; the S3 and MinIO variables only matter to the Vitest part.
 * @param {{vitest: boolean, rust: boolean}} parts - parts to run.
 * @returns {string | undefined} an error message, or undefined when the environment is complete.
 */
function envProblem(parts) {
  if (!process.env.DATABASE_URL) {
    return 'DATABASE_URL must be set (see README "Integration tests").';
  }
  // policy-guard's Rust DB tests log in as magnet_policy_guard, not as DATABASE_URL's user.
  if (parts.rust && !process.env.POLICY_GUARD_DB_PASSWORD) {
    return 'POLICY_GUARD_DB_PASSWORD must be set to the magnet_policy_guard login password.';
  }
  if (!parts.vitest) return undefined;
  const missingS3 = S3_VARS.filter((name) => !process.env[name]);
  if (missingS3.length > 0) {
    return `${missingS3.join(', ')} must be set to a MinIO with the magnet-shared bucket (see README "Integration tests").`;
  }
  const missingMinio = MINIO_VARS.filter((name) => !process.env[name]);
  if (missingMinio.length === 0) return undefined;
  return `${missingMinio.join(', ')} must be set for the scoped MinIO user tests (see README "Integration tests").`;
}

/**
 * Run the whole integration flow and return its summary.
 * @returns {{status: number, summary: {vitest: {passed: number, skipped: number, failed: number}, cargo: {passed: number, ignored: number, failed: number}} | undefined}} exit code and counts (undefined when the environment was incomplete).
 */
export function runIntegration() {
  const parts = selectParts(process.env.INTEGRATION_PART);
  if (!parts) {
    console.error(`INTEGRATION_PART must be unset or one of: ${PARTS.join(', ')}`);
    return { status: 1, summary: undefined };
  }
  const problem = envProblem(parts);
  if (problem) {
    console.error(problem);
    return { status: 1, summary: undefined };
  }
  preferRustup();
  const reportDir = resolve(root, process.env.INTEGRATION_REPORT_DIR || 'test-results');
  const prepared = prepareTestEnv(process.env, root);
  if (!prepared.ok) return { status: 1, summary: undefined };
  const env = {
    ...prepared.env,
    REQUIRE_INTEGRATION_SERVICES: '1',
    TEMPORAL_TEST_SERVER: process.env.TEMPORAL_TEST_SERVER || '1',
    VITEST_REPORT_DIR: reportDir,
    VITEST_SUITE: 'integration',
  };
  const vitest = parts.vitest ? execVitest(env, reportDir) : 0;
  const cargo = parts.rust
    ? execCargo(env)
    : { status: 0, counts: { passed: 0, ignored: 0, failed: 0 } };
  const skipped = parts.vitest ? assertNoSkipped([reportDir]) : 0;
  const vitestSummary = parts.vitest
    ? vitestCounts(reportDir)
    : { passed: 0, skipped: 0, failed: 0 };
  const summary = { vitest: vitestSummary, cargo: cargo.counts };
  return { status: vitest || cargo.status || skipped ? 1 : 0, summary };
}

/**
 * Run the service-backed Vitest suites of every package into a fresh report directory.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @param {string} reportDir - Vitest JSON report directory, emptied first.
 * @returns {number} exit status.
 */
function execVitest(env, reportDir) {
  let concurrency;
  try {
    concurrency = packageConcurrency(env.INTEGRATION_PACKAGE_CONCURRENCY, {
      name: 'INTEGRATION_PACKAGE_CONCURRENCY',
      fallback: DEFAULT_PACKAGE_CONCURRENCY,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  rmSync(reportDir, { recursive: true, force: true });
  mkdirSync(reportDir, { recursive: true });
  return exec(
    'pnpm',
    [
      concurrencyFlag(concurrency),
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
