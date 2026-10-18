#!/usr/bin/env node
/**
 * Root test entrypoint.
 * Without arguments: runs every workspace package's `test` script, then
 * `cargo test --workspace` for the Rust crates and services.
 * With test-file arguments (repo-relative): runs each owning package's
 * `test` script scoped to its files, so `pnpm test -- path/to/x.test.ts` works.
 */
/* global process, URL */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { preferRustup } from './rustup-path.mjs';
import { readDatabaseUrl, runWithTestDatabases } from './run-tests-db.mjs';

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
 * @returns {number} exit status.
 */
function pnpm(args, cwd) {
  return run('pnpm', args, cwd);
}

/**
 * Run a command, inheriting stdio.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @param {string} cwd - working directory.
 * @returns {number} exit status.
 */
function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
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
  return run('cargo', ['test', '--manifest-path', join(crateDir, 'Cargo.toml'), ...target], root);
}

/**
 * Whole-repo run. With a base DATABASE_URL, packages run one at a time against their own migrated
 * test copies (the dev database is never written). If provisioning fails, warn once and fall
 * back to the shared database, one package at a time, since parallel runs would exhaust its
 * connection slots. Without a database the DB suites skip and packages stay parallel.
 * @param {string} baseUrl - base DATABASE_URL, or empty.
 * @returns {Promise<number>} exit status.
 */
async function runAll(baseUrl) {
  if (baseUrl) {
    const isolated = await runWithTestDatabases(root, baseUrl);
    if ('status' in isolated) return isolated.status;
    process.stderr.write(`warning: ${isolated.reason}; using the shared database\n`);
  }
  return runShared(baseUrl);
}

/**
 * Run `pnpm -r test` then cargo, and name whichever failed as the last stderr line.
 * @param {string} baseUrl - base DATABASE_URL, or empty (packages then stay parallel).
 * @returns {number} exit status.
 */
function runShared(baseUrl) {
  const concurrency = baseUrl ? ['--workspace-concurrency=1'] : [];
  const pnpmStatus = pnpm(['-r', ...concurrency, '--if-present', 'test'], root);
  const cargoStatus = run('cargo', ['test', '--workspace'], root);
  const failed = [pnpmStatus && 'pnpm -r test', cargoStatus && 'cargo'].filter(Boolean);
  if (failed.length > 0) process.stderr.write(`failed: ${failed.join(', ')}\n`);
  return cargoStatus || pnpmStatus;
}

let status = 0;
if (files.length === 0) {
  status = await runAll(readDatabaseUrl(root));
} else {
  const rustFiles = files.filter((file) => file.endsWith('.rs') && crateDirOf(file));
  for (const file of rustFiles) {
    status = cargoTest(crateDirOf(file) ?? root, file) || status;
  }
  const jsFiles = files.filter((file) => !rustFiles.includes(file));
  for (const [dir, scoped] of groupByPackage(jsFiles)) {
    status = pnpm(['run', 'test', ...scoped], dir) || status;
  }
}
process.exit(status);
