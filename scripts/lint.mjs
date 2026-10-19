#!/usr/bin/env node
/**
 * Root lint entrypoint.
 * Always lints the whole repo: Prettier, every package's `lint` script
 * (ESLint, buf lint), then rustfmt and clippy. File arguments (appended by
 * changed-files check runners) are ignored on purpose: cargo and buf lint
 * operate on whole workspaces, and a full pass is cheap here.
 * The step list is exported so `pnpm gate` runs the same steps one by one.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { preferRustup } from './rustup-path.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Lint steps in run order; `name` is the short id the gate records. */
export const LINT_STEPS = [
  { name: 'prettier', cmd: 'prettier', args: ['--check', '.'] },
  { name: 'packages', cmd: 'pnpm', args: ['-r', '--if-present', 'lint'] },
  { name: 'rustfmt', cmd: 'cargo', args: ['fmt', '--all', '--check'] },
  {
    name: 'clippy',
    cmd: 'cargo',
    args: ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'],
  },
];

/**
 * Run every lint step, continuing after a failure so all problems show at once.
 * @returns {number} process exit code.
 */
export function main() {
  preferRustup();
  let status = 0;
  for (const { cmd, args } of LINT_STEPS) {
    const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
    status = (result.status ?? 1) || status;
  }
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
