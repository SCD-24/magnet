#!/usr/bin/env node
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
const POLL_MS = 500;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function die(message) {
  console.error(`infra:up: ${message}`);
  process.exit(EXIT_FAIL);
}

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

function composePs(services) {
  const args = ['compose', 'ps', '--all', '--format', 'json', ...services];
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : (result.stderr ?? '');
    die(`docker compose ps failed\n${detail}`.trimEnd());
  }
  return parseComposePs(result.stdout);
}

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
