#!/usr/bin/env node
/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveAffectedHere } from './affected.mjs';
import { isEntry } from './is-entry.mjs';
import { concurrencyFlag, packageConcurrency } from './package-concurrency.mjs';
import { preferRustup } from './rustup-path.mjs';
import { resolveSocketSkips, skipArgs } from './sandbox-skips.mjs';
import { prepareTestEnv } from './test-db.mjs';

const INTEGRATION_SUFFIXES = ['.db.test.ts', '.temporal.test.ts'];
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
  'MINIO_MEMORY_ENGINE_PASSWORD',
  'MINIO_MC_IMAGE',
  'REQUIRE_INTEGRATION_SERVICES',
];

function unitEnv() {
  const env = { ...process.env, VITEST_SUITE: 'unit' };
  for (const name of SERVICE_VARS) delete env[name];
  return env;
}

function integrationEnv() {
  const prepared = prepareTestEnv({ ...process.env, VITEST_SUITE: 'integration' }, root);
  return prepared.ok ? prepared.env : undefined;
}

const MAX_WORKERS = process.env.TEST_MAX_WORKERS || '25%';
const PERCENT = 100;

function workerCount(cap) {
  const value = Number.parseFloat(cap);
  if (!Number.isFinite(value))
    throw new Error(`TEST_MAX_WORKERS must be a count or a percentage, got '${cap}'`);
  const count = cap.endsWith('%')
    ? Math.floor((availableParallelism() * value) / PERCENT)
    : Math.floor(value);
  return Math.max(1, count);
}

const WORKER_COUNT = String(workerCount(MAX_WORKERS));
const DEFAULT_PACKAGE_CONCURRENCY = 2;
const PACKAGE_CONCURRENCY = packageConcurrency(process.env.TEST_PACKAGE_CONCURRENCY, {
  name: 'TEST_PACKAGE_CONCURRENCY',
  fallback: DEFAULT_PACKAGE_CONCURRENCY,
});

function withCargoCap(env) {
  return { CARGO_BUILD_JOBS: WORKER_COUNT, RUST_TEST_THREADS: WORKER_COUNT, ...env };
}

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const FIRST_ARG_INDEX = 2;
const TESTS_PREFIX_LEN = 'tests/'.length;
const RS_SUFFIX_LEN = '.rs'.length;

function packageDirOf(file) {
  let dir = dirname(resolve(root, file));
  while (dir !== root && !existsSync(join(dir, 'package.json'))) {
    dir = dirname(dir);
  }
  return dir;
}

function pnpm(args, cwd, env) {
  return run('pnpm', args, cwd, env);
}

function run(cmd, args, cwd, env = process.env) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit', env });
  return result.status ?? 1;
}

const PLAYWRIGHT_SPEC = /^apps\/web-app\/e2e\/.+\.spec\.ts$/;
const E2E_SCRIPT = 'test:e2e:shards';
const E2E_PORT_BASE_DEFAULT = '47300';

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

function crateDirOf(file) {
  let dir = dirname(resolve(root, file));
  while (dir !== root) {
    if (existsSync(join(dir, 'Cargo.toml'))) return dir;
    dir = dirname(dir);
  }
  return undefined;
}

function cargoTest(crateDir, file) {
  const rel = relative(crateDir, resolve(root, file));
  const target = /^tests\/[^/]+\.rs$/.test(rel)
    ? ['--test', rel.slice(TESTS_PREFIX_LEN, rel.length - RS_SUFFIX_LEN)]
    : [];
  const args = ['test', '--manifest-path', join(crateDir, 'Cargo.toml'), ...target];
  return run('cargo', args, root, withCargoCap(process.env));
}

const SCRIPTS_DIR = 'scripts';

function runScriptTests(env) {
  const files = readdirSync(join(root, SCRIPTS_DIR))
    .filter((name) => name.endsWith(NODE_TEST_SUFFIX))
    .map((name) => join(SCRIPTS_DIR, name));
  return files.length > 0 ? run('node', ['--test', ...files], root, env) : 0;
}

async function runAll() {
  const env = unitEnv();
  const pnpmArgs = ['-r', '--if-present', concurrencyFlag(PACKAGE_CONCURRENCY), 'test'];
  const pnpmStatus = pnpm(pnpmArgs, root, env);
  const scriptsStatus = runScriptTests(env);
  const cargoArgs = ['test', '--workspace', ...skipArgs(await resolveSocketSkips())];
  const cargoStatus = run('cargo', cargoArgs, root, withCargoCap(env));
  const failed = [
    pnpmStatus && 'pnpm -r test',
    scriptsStatus && 'scripts tests',
    cargoStatus && 'cargo',
  ].filter(Boolean);
  if (failed.length > 0) process.stderr.write(`failed: ${failed.join(', ')}\n`);
  return cargoStatus || scriptsStatus || pnpmStatus;
}

const AFFECTED_FLAG = '--affected';

export function affectedCommands(affected, concurrency = PACKAGE_CONCURRENCY) {
  const commands = [];
  if (affected.pnpm.length > 0) {
    const filters = affected.pnpm.flatMap((name) => ['--filter', name]);
    const args = [...filters, '--if-present', concurrencyFlag(concurrency), 'run', 'test'];
    commands.push({ cmd: 'pnpm', args });
  }
  if (affected.cargo.length > 0) {
    const packages = affected.cargo.flatMap((name) => ['-p', name]);
    commands.push({ cmd: 'cargo', args: ['test', ...packages] });
  }
  return commands;
}

async function runAffected() {
  const affected = resolveAffectedHere();
  process.stderr.write(`affected: ${JSON.stringify(affected)}\n`);
  if (affected.full) return runAll();
  const commands = affectedCommands(affected);
  if (commands.length === 0) process.stderr.write('affected: no package or crate to test\n');
  const env = unitEnv();
  const skips = skipArgs(await resolveSocketSkips());
  let status = 0;
  for (const { cmd, args } of commands) {
    const full = cmd === 'cargo' ? [...args, ...skips] : args;
    status = run(cmd, full, root, cmd === 'cargo' ? withCargoCap(env) : env) || status;
  }
  return status;
}

const NODE_TEST_SUFFIX = '.test.mjs';

export function isNodeTestFile(file) {
  return file.endsWith(NODE_TEST_SUFFIX) && packageDirOf(file) === root;
}

export function e2eEnv(env) {
  return { ...env, E2E_PORT_BASE: env.E2E_PORT_BASE || E2E_PORT_BASE_DEFAULT };
}

async function main(files) {
  const named = files.filter((file) => file !== AFFECTED_FLAG);
  if (named.length > 0) return runFiles(named);
  return files.includes(AFFECTED_FLAG) ? await runAffected() : await runAll();
}

function runFiles(files) {
  let status = 0;
  const rustFiles = files.filter((file) => file.endsWith('.rs') && crateDirOf(file));
  for (const file of rustFiles) {
    status = cargoTest(crateDirOf(file) ?? root, file) || status;
  }
  const nodeFiles = files.filter(isNodeTestFile);
  if (nodeFiles.length > 0)
    status = run('node', ['--test', ...nodeFiles], root, unitEnv()) || status;
  const jsFiles = files.filter((file) => !rustFiles.includes(file) && !nodeFiles.includes(file));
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

export { isEntry };

if (isEntry(process.argv[1], import.meta.url)) {
  preferRustup();
  process.exit(await main(process.argv.slice(FIRST_ARG_INDEX).filter((arg) => arg !== '--')));
}
