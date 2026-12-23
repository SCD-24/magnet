#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function localTemporalEnv(env) {
  return { ...env, VITEST_SUITE: 'local', TEMPORAL_LOCAL_SERVER: '1' };
}

const FIRST_ARG_INDEX = 2;

export function main(args = process.argv.slice(FIRST_ARG_INDEX)) {
  const result = spawnSync(
    'pnpm',
    ['--filter', '@magnet/agent-runtime', 'exec', 'vitest', 'run', ...args],
    { cwd: root, stdio: 'inherit', env: localTemporalEnv(process.env) },
  );
  return result.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main();
