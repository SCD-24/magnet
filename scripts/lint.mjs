#!/usr/bin/env node
/**
 * Root lint entrypoint.
 * Always lints the whole repo: Prettier, every package's `lint` script
 * (ESLint, buf lint), then rustfmt and clippy. File arguments (appended by
 * changed-files check runners) are ignored on purpose: cargo and buf lint
 * operate on whole workspaces, and a full pass is cheap here.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { preferRustup } from './rustup-path.mjs';

preferRustup();

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');

const steps = [
  ['prettier', ['--check', '.']],
  ['pnpm', ['-r', '--if-present', 'lint']],
  ['cargo', ['fmt', '--all', '--check']],
  ['cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings']],
];

let status = 0;
for (const [cmd, args] of steps) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  status = (result.status ?? 1) || status;
}
process.exit(status);
