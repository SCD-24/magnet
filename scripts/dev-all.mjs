#!/usr/bin/env node
/**
 * One-command local start: `pnpm dev:all`.
 * Validates .env against .env.example, checks the infra containers, creates dev mTLS material,
 * runs db:migrate, then starts every service in deploy/services.yaml with prefixed, colored logs.
 * Ctrl+C stops everything.
 */
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { runServices } from './dev-all-run.mjs';
import { formatEnvReport, parseEnv, validateEnv } from './dev-all-env.mjs';
import {
  buildServiceList,
  infraServices,
  infraStatus,
  missingInfra,
  parseComposePs,
  parseServiceLines,
} from './dev-all-services.mjs';
import { ensureDevTls, resolveTlsDir } from './dev-all-tls.mjs';
import { preferRustup } from './rustup-path.mjs';

const EXIT_FAIL = 1;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const composeDir = resolve(root, 'deploy/compose');

/**
 * Print an error to stderr and exit 1.
 * @param {string} message - what to tell the user.
 * @returns {never}
 */
function die(message) {
  console.error(message);
  process.exit(EXIT_FAIL);
}

/**
 * Read a file relative to the repo root.
 * @param {string} path - repo-relative path.
 * @returns {string} file contents.
 */
function read(path) {
  return readFileSync(resolve(root, path), 'utf8');
}

/**
 * Read and validate `.env` against `.env.example`.
 * @returns {Record<string, string>} parsed dotenv values.
 */
function loadEnv() {
  if (!existsSync(resolve(root, '.env'))) {
    throw new Error(
      '.env not found. Run: cp .env.example .env, fill it in, then re-run pnpm dev:all',
    );
  }
  const envText = read('.env');
  const report = validateEnv(read('.env.example'), envText);
  if (report.missing.length > 0 || report.empty.length > 0) die(formatEnvReport(report));
  return parseEnv(envText);
}

/**
 * Run a `docker compose` query and return its stdout.
 * @param {string[]} args - arguments after `docker compose`.
 * @returns {string} raw stdout.
 */
function dockerCompose(args) {
  const result = spawnSync('docker', ['compose', ...args], { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const detail = result.error ? result.error.message : (result.stderr ?? '');
    throw new Error(`Could not query Docker (is it installed and running?)\n${detail}`.trimEnd());
  }
  return result.stdout;
}

/**
 * Fail unless every infra container is running or, for one-shot jobs, has exited 0.
 * App services and `migrate` are not checked.
 * @param {{ services?: { name: string }[] }} manifest - parsed deploy manifest.
 * @returns {void}
 */
function checkInfra(manifest) {
  const configured = parseServiceLines(dockerCompose(['config', '--services']));
  const expected = infraServices(configured, manifest);
  const entries = parseComposePs(dockerCompose(['ps', '--all', '--format', 'json']));
  const { running, completed } = infraStatus(entries);
  const missing = missingInfra(expected, running, completed);
  if (missing.length === 0) return;
  throw new Error(
    `Infra containers not running (or exited non-zero): ${missing.join(', ')}. ` +
      'Run `pnpm infra:up` first, then re-run pnpm dev:all.',
  );
}

/**
 * Ensure dev TLS material exists and say what happened (never key contents).
 * @param {{ services?: unknown[] }} manifest - parsed deploy manifest.
 * @returns {void}
 */
function prepareTls(manifest) {
  const tlsDir = resolveTlsDir(composeDir);
  const result = ensureDevTls({ manifest, tlsDir });
  if (result.status === 'generated') {
    console.log(
      `Generated local dev TLS (CA + certs for ${result.services.join(', ')}) in ${tlsDir}: ` +
        `${result.created.join(', ')}. Delete the directory to regenerate.`,
    );
  } else {
    console.log(`Using existing TLS material in ${tlsDir}`);
  }
}

/**
 * Apply database migrations; exit with their status on failure.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {void}
 */
function migrate(dotenv) {
  const env = { ...process.env, DATABASE_URL: dotenv.DATABASE_URL };
  const result = spawnSync('pnpm', ['db:migrate'], { cwd: root, stdio: 'inherit', env });
  if (result.status === 0) return;
  console.error('dev:all: db:migrate failed');
  process.exit(result.status ?? EXIT_FAIL);
}

/**
 * Start every service from the manifest.
 * @param {{ services: unknown[] }} manifest - parsed deploy manifest.
 * @param {Record<string, string>} dotenv - parsed .env.
 * @returns {void}
 */
function startServices(manifest, dotenv) {
  const tlsDir = resolveTlsDir(composeDir);
  const specs = buildServiceList(manifest, dotenv, { composeDir, tlsDir });
  const names = specs.map((spec) => spec.name).join(', ');
  console.log(`Starting ${specs.length} services: ${names}`);
  runServices(specs, root);
}

/**
 * Entry point.
 * @returns {void}
 */
function main() {
  preferRustup();
  const dotenv = loadEnv();
  const manifest = parse(read('deploy/services.yaml'));
  checkInfra(manifest);
  prepareTls(manifest);
  migrate(dotenv);
  startServices(manifest, dotenv);
}

try {
  main();
} catch (err) {
  die(`dev:all: ${err instanceof Error ? err.message : String(err)}`);
}
