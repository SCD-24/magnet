#!/usr/bin/env node
/**
 * `pnpm infra:up`: start only the infrastructure containers. docker-compose.yml includes the
 * generated app services and the one-shot `migrate`; those are excluded (dev:all runs the apps
 * and migrations itself).
 */
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { composeUpArgs, infraServices, parseServiceLines } from './dev-all-services.mjs';

const EXIT_FAIL = 1;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Print an error to stderr and exit 1.
 * @param {string} message - what to tell the user.
 * @returns {never}
 */
function die(message) {
  console.error(`infra:up: ${message}`);
  process.exit(EXIT_FAIL);
}

/**
 * List every service in the Compose project.
 * @returns {string[]} service names.
 */
function composeServices() {
  const result = spawnSync('docker', ['compose', 'config', '--services'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : (result.stderr ?? '');
    die(`could not query Docker (is it installed and running?)\n${detail}`.trimEnd());
  }
  return parseServiceLines(result.stdout);
}

/**
 * Entry point: start infra services and exit with docker's status.
 * @returns {void}
 */
function main() {
  const manifest = parse(readFileSync(resolve(root, 'deploy/services.yaml'), 'utf8'));
  const services = infraServices(composeServices(), manifest);
  if (services.length === 0) die('no infrastructure services found in the Compose project');
  const result = spawnSync('docker', composeUpArgs(services), { cwd: root, stdio: 'inherit' });
  if (result.error) die(`failed to run docker: ${result.error.message}`);
  if (result.status !== 0) console.error('infra:up: docker compose up failed');
  process.exit(result.status ?? EXIT_FAIL);
}

main();
