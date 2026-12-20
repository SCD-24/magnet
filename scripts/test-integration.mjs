#!/usr/bin/env node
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
const CARGO_PACKAGES = ['policy-guard', 'computer-runtime'];
const TEST_KIND = 'test';
const DEFAULT_PACKAGE_CONCURRENCY = 1;
const PARTS = ['vitest', 'rust'];
const S3_VARS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
];
const MINIO_VARS = [
  'MINIO_ROOT_USER',
  'MINIO_ROOT_PASSWORD',
  'MINIO_PLATFORM_API_PASSWORD',
  'MINIO_AGENT_WORKER_PASSWORD',
  'MINIO_COMPUTER_RUNTIME_PASSWORD',
  'MINIO_MEMORY_ENGINE_PASSWORD',
  'MINIO_MC_IMAGE',
];

function exec(cmd, args, env) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env });
  return result.status ?? 1;
}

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

function enabledCargoFeatures(env) {
  return (env.INTEGRATION_CARGO_FEATURES ?? '').split(/[\s,]+/).filter(Boolean);
}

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

function cargoTestArgs(run) {
  const args = ['test', '--no-fail-fast', '-p', run.pkg];
  if (run.features.length > 0) args.push('--features', run.features.join(','));
  for (const test of run.tests) args.push('--test', test);
  return args;
}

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

function vitestCounts(dir) {
  try {
    const { passed, skipped, failed } = summarizeDir(dir);
    return { passed, skipped, failed };
  } catch {
    return { passed: 0, skipped: 0, failed: 0 };
  }
}

function selectParts(value) {
  if (value === undefined) return { vitest: true, rust: true };
  if (!PARTS.includes(value)) return undefined;
  return { vitest: value === 'vitest', rust: value === 'rust' };
}

function envProblem(parts) {
  if (!process.env.DATABASE_URL) {
    return 'DATABASE_URL must be set (see README "Integration tests").';
  }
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

export function main() {
  return runIntegration().status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
