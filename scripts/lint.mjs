#!/usr/bin/env node
/**
 * Root lint entrypoint.
 * Always lints the whole repo: Prettier, one cached ESLint run over
 * packages/services/infra, the web-app lint, buf lint, then rustfmt and clippy.
 * `--only=a,b` runs just the named steps (unknown name: exit 2). Other file
 * arguments (appended by changed-files check runners) are ignored on purpose:
 * cargo and buf lint operate on whole workspaces, and a full pass is cheap.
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
  {
    name: 'prettier',
    cmd: 'prettier',
    args: ['--check', '--cache', '--cache-strategy', 'content', '.'],
  },
  {
    name: 'eslint',
    cmd: 'eslint',
    args: [
      '--cache',
      '--cache-strategy',
      'content',
      '--cache-location',
      'node_modules/.cache/eslint/',
      'packages',
      'services',
      'infra',
    ],
  },
  { name: 'web-app', cmd: 'pnpm', args: ['--filter', '@magnet/web-app', 'lint'] },
  { name: 'buf', cmd: 'pnpm', args: ['--filter', '@magnet/guard-proto', 'lint:buf'] },
  { name: 'rustfmt', cmd: 'cargo', args: ['fmt', '--all', '--check'] },
  {
    name: 'clippy',
    cmd: 'cargo',
    args: ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'],
  },
];

/**
 * Pick lint steps by name, keeping run order.
 * @param {string[] | undefined} only step names; undefined selects all.
 * @returns {typeof LINT_STEPS} the selected steps.
 * @throws {Error} when a name matches no step.
 */
export function selectSteps(only) {
  if (!only) return LINT_STEPS;
  if (only.length === 0) throw new Error('--only needs at least one step name');
  const known = LINT_STEPS.map((s) => s.name);
  const unknown = only.filter((n) => !known.includes(n));
  if (unknown.length > 0) {
    throw new Error(`unknown lint step(s): ${unknown.join(', ')} (known: ${known.join(', ')})`);
  }
  return LINT_STEPS.filter((s) => only.includes(s.name));
}

/**
 * Run the lint steps, continuing after a failure so all problems show at once.
 * @param {string[]} argv CLI arguments; only `--only=a,b` is honoured.
 * @returns {number} process exit code (2 for an unknown step name).
 */
export function main(argv = process.argv.slice(2)) {
  const flag = argv.find((a) => a.startsWith('--only='));
  let steps;
  try {
    steps = selectSteps(flag?.slice('--only='.length).split(',').filter(Boolean));
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  preferRustup();
  let status = 0;
  for (const { cmd, args } of steps) {
    const result = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
    status = (result.status ?? 1) || status;
  }
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
