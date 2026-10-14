#!/usr/bin/env node
/**
 * Root test entrypoint.
 * Without arguments: runs every workspace package's `test` script, then
 * `cargo test --workspace` for the Rust crates and services.
 * With test-file arguments (repo-relative): runs each owning package's
 * `test` script scoped to its files, so `pnpm test -- path/to/x.test.ts` works.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const files = process.argv.slice(2).filter((arg) => arg !== '--');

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

let status = 0;
if (files.length === 0) {
  status = pnpm(['-r', '--if-present', 'test'], root);
  status = run('cargo', ['test', '--workspace'], root) || status;
} else {
  for (const [dir, scoped] of groupByPackage(files)) {
    status = pnpm(['run', 'test', ...scoped], dir) || status;
  }
}
process.exit(status);
