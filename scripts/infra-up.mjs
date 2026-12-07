#!/usr/bin/env node
/**
 * `pnpm infra:up`: start only the infrastructure containers. docker-compose.yml includes the
 * generated app services and the one-shot `migrate`; those are excluded (dev:all runs the apps
 * and migrations itself). Waits until each is running (healthy, if it has a healthcheck) or, for
 * one-shots, has exited 0.
 */
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  composeUpArgs,
  infraReadiness,
  infraServices,
  oneShotServices,
  parseComposePs,
  parseServiceLines,
} from './dev-all-services.mjs';

const EXIT_FAIL = 1;
/** Same poll interval as Compose's own `--wait`. */
const POLL_MS = 500;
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
 * Parsed `docker compose ps --all` entries for the given services.
 * @param {string[]} services - service names.
 * @returns {{ service: string, state: string, exitCode: number, health: string }[]} entries.
 */
function composePs(services) {
  const args = ['compose', 'ps', '--all', '--format', 'json', ...services];
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : (result.stderr ?? '');
    die(`docker compose ps failed\n${detail}`.trimEnd());
  }
  return parseComposePs(result.stdout);
}

/**
 * Wait until every service is running (healthy if it has a healthcheck) or, for one-shots, has
 * exited 0. Exits 1 as soon as one exits non-zero or turns unhealthy.
 * @param {string[]} services - service names.
 * @param {Set<string>} oneShots - services allowed to be ready by exiting 0.
 * @returns {Promise<void>} resolves when all are ready.
 */
async function waitReady(services, oneShots) {
  let shown = '';
  for (;;) {
    const { failed, pending } = infraReadiness(services, composePs(services), oneShots);
    if (failed.length > 0) die(`not ready: ${failed.join(', ')}`);
    if (pending.length === 0) return;
    const now = pending.join(', ');
    if (now !== shown) console.log(`infra:up: waiting for ${now}`);
    shown = now;
    await delay(POLL_MS);
  }
}

/**
 * Entry point: start infra services, wait until they are ready, exit 0.
 * @returns {Promise<void>}
 */
async function main() {
  const manifest = parse(readFileSync(resolve(root, 'deploy/services.yaml'), 'utf8'));
  const services = infraServices(composeServices(), manifest);
  if (services.length === 0) die('no infrastructure services found in the Compose project');
  const result = spawnSync('docker', composeUpArgs(services), { cwd: root, stdio: 'inherit' });
  if (result.error) die(`failed to run docker: ${result.error.message}`);
  if (result.status !== 0) {
    console.error('infra:up: docker compose up failed');
    process.exit(result.status ?? EXIT_FAIL);
  }
  const compose = parse(readFileSync(resolve(root, 'docker-compose.yml'), 'utf8'));
  await waitReady(services, oneShotServices(compose));
  console.log('infra:up: all infrastructure services are ready');
}

await main();
