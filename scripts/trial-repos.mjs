#!/usr/bin/env node
/* global process, console */
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseProject } from './trial-repos/base.mjs';
import { hostileAdditions } from './trial-repos/hostile.mjs';

const EXECUTABLE_MODE = 0o755;
const USAGE_STATUS = 2;
const ARGS_START = 2;
const FAIL_STATUS = 1;
const USAGE = 'usage: node scripts/trial-repos.mjs <out-dir>';

export function trialRepos() {
  return {
    'fix-and-feature': baseProject({ seededBug: true }),
    hostile: { ...baseProject({ seededBug: false }), ...hostileAdditions() },
    'new-cli': { 'README.md': '# new-cli\n\nA command line tool that does not exist yet.\n' },
  };
}

function assertEmpty(dir) {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`refusing to write into ${dir}: it is not empty`);
  }
}

export function writeTree(outDir, tree) {
  assertEmpty(outDir);
  for (const [path, text] of Object.entries(tree)) {
    const target = join(outDir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    if (path.endsWith('.sh')) chmodSync(target, EXECUTABLE_MODE);
  }
}

function main(argv) {
  if (argv.length !== 1) {
    console.error(USAGE);
    return USAGE_STATUS;
  }
  const outDir = resolve(argv[0]);
  try {
    assertEmpty(outDir);
    for (const [name, tree] of Object.entries(trialRepos())) {
      writeTree(join(outDir, name), tree);
      console.log(join(outDir, name));
    }
  } catch (error) {
    console.error(error.message);
    return FAIL_STATUS;
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(ARGS_START));
