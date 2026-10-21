/**
 * Helpers for running the root test gate against per-package test databases.
 * Never logs the database URL or credentials.
 */
/* global process */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Maximum number of package test scripts running at once. Every copy lives in the same cluster,
 * so they share its max_connections (200 locally, set in docker-compose.yml; ~75 held by
 * Temporal). Two or more DB-heavy suites at once still exhausted the slots ("remaining connection
 * slots are reserved"), so packages run one at a time; the copies still keep the dev database
 * untouched and clean.
 */
export const WORKER_COUNT = 1;
/** Slug of the database copy used by `cargo test`. */
export const CARGO_SLUG = 'cargo';
/** Test-runner lines naming a failed test (Vitest `FAIL`/`×`, Jest `✕`), echoed in the summary. */
const FAILURE_LINE = /\bFAIL\b|×|✕/;
/** Exit status reported when a child cannot be started. */
const FAILURE_STATUS = 1;
/** Number of random base-36 characters appended to the pid in a run id. */
const RUN_ID_RANDOM_LENGTH = 6;
/** Radix used to render run ids. */
const RUN_ID_RADIX = 36;
/** Offset skipping the leading `0.` of a stringified random number. */
const RANDOM_DIGITS_OFFSET = 2;

/**
 * Read the base DATABASE_URL as pnpm-run commands see it. A pnpm wrapper (the Forestree IDE
 * check wrapper) may inject DATABASE_URL only into the commands it runs, so probe through pnpm.
 * @param {string} root - repo root.
 * @returns {string} the URL, or an empty string when none is visible.
 */
export function readDatabaseUrl(root) {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const probe = spawnSync(
    'pnpm',
    ['exec', 'node', '-e', 'process.stdout.write(process.env.DATABASE_URL ?? "")'],
    { cwd: root, encoding: 'utf8' },
  );
  return probe.stdout ?? '';
}

/**
 * List workspace packages (excluding the root) that define a `test` script.
 * @param {string} root - repo root.
 * @returns {{ name: string, dir: string }[] | undefined} packages with a test script, or
 *   undefined when they cannot be listed (the caller falls back rather than run none).
 */
export function listTestPackages(root) {
  const listed = spawnSync('pnpm', ['-r', 'ls', '--json', '--depth', '-1'], {
    cwd: root,
    encoding: 'utf8',
  });
  const all = listed.status === 0 ? parseJson(listed.stdout) : undefined;
  if (!Array.isArray(all)) return undefined;
  const packages = all
    .filter((pkg) => resolve(pkg.path) !== resolve(root) && hasTestScript(pkg.path))
    .map((pkg) => ({ name: pkg.name, dir: pkg.path }));
  return packages.length > 0 ? packages : undefined;
}

/**
 * @param {string | undefined} text - JSON text.
 * @returns {unknown} the parsed value, or undefined when it is not valid JSON.
 */
function parseJson(text) {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return undefined;
  }
}

/**
 * @param {string} dir - package directory.
 * @returns {boolean} whether its package.json has a `test` script.
 */
function hasTestScript(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  return Boolean(manifest.scripts?.test);
}

/**
 * Create one migrated database copy per slug via `@magnet/db test-dbs`.
 * @param {string} root - repo root.
 * @param {string} baseUrl - base DATABASE_URL.
 * @param {string[]} slugs - copy names.
 * @param {string} runId - run id making the database names unique to this run.
 * @returns {Record<string, string> | undefined} slug -> URL, or undefined on failure.
 */
export function provisionDatabases(root, baseUrl, slugs, runId) {
  const args = ['--silent', '--filter', '@magnet/db', 'test-dbs', '--run', runId, ...slugs];
  const result = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: baseUrl },
  });
  if (result.status !== 0) {
    // test-dbs logs only messages, never the URL, so its stderr is safe to show.
    process.stderr.write(result.stderr ?? '');
    return undefined;
  }
  const line = (result.stdout ?? '').split('\n').findLast((l) => l.startsWith('{'));
  const urls = parseJson(line);
  const complete = urls && slugs.every((slug) => typeof urls[slug] === 'string');
  return complete ? urls : undefined;
}

/**
 * Run one package's test script, prefixing each output line with the package name.
 * @param {{ name: string, dir: string }} pkg - package to test.
 * @param {string} url - its test database URL.
 * @param {string[]} failures - collects the package's failed-test lines.
 * @returns {Promise<number>} exit status.
 */
function runPackage(pkg, url, failures) {
  return new Promise((resolve) => {
    const child = spawn('pnpm', ['run', 'test'], {
      cwd: pkg.dir,
      env: { ...process.env, DATABASE_URL: url },
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        process.stdout.write(`[${pkg.name}] ${line}\n`);
        if (FAILURE_LINE.test(line)) failures.push(`[${pkg.name}] ${line.trim()}`);
      });
    }
    child.on('error', () => resolve(FAILURE_STATUS));
    child.on('close', (code) => resolve(code ?? FAILURE_STATUS));
  });
}

/**
 * Run all packages with a bounded worker pool; every package runs even if one fails.
 * @param {{ name: string, dir: string }[]} packages - packages to test.
 * @param {Record<string, string>} urls - package name -> test database URL.
 * @param {string[]} failures - collects failed-test lines from every package.
 * @returns {Promise<string[]>} names of the packages that failed.
 */
export async function runPackagesParallel(packages, urls, failures) {
  const queue = [...packages];
  const failed = [];
  const worker = async () => {
    for (let pkg = queue.shift(); pkg; pkg = queue.shift()) {
      if ((await runPackage(pkg, urls[pkg.name], failures)) !== 0) failed.push(pkg.name);
    }
  };
  await Promise.all(Array.from({ length: WORKER_COUNT }, worker));
  return failed;
}

/**
 * Run `cargo test --workspace` against a test database.
 * @param {string} root - repo root.
 * @param {string} url - the cargo copy's URL.
 * @returns {number} exit status.
 */
export function runCargo(root, url) {
  const result = spawnSync('cargo', ['test', '--workspace'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url },
  });
  return result.status ?? FAILURE_STATUS;
}

/**
 * @returns {string} a run id unique to this process and moment.
 */
function newRunId() {
  const random = Math.random()
    .toString(RUN_ID_RADIX)
    .slice(RANDOM_DIGITS_OFFSET, RANDOM_DIGITS_OFFSET + RUN_ID_RANDOM_LENGTH);
  return `${process.pid.toString(RUN_ID_RADIX)}${random}`;
}

/**
 * Drop every database of a run; a failure only warns.
 * @param {string} root - repo root.
 * @param {string} baseUrl - base DATABASE_URL.
 * @param {string} runId - run to clean up.
 */
function dropRunDatabases(root, baseUrl, runId) {
  const args = ['--silent', '--filter', '@magnet/db', 'test-dbs', '--run', runId, '--drop'];
  const result = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: baseUrl },
  });
  if (result.status !== 0) {
    process.stderr.write(`warning: could not drop test databases for run ${runId}\n`);
  }
}

/**
 * Provision per-run copies, run every package plus cargo against them, then drop the copies.
 * @param {string} root - repo root.
 * @param {string} baseUrl - base DATABASE_URL.
 * @returns {Promise<{ status: number } | { reason: string }>} exit status, or why the isolated
 *   run could not start (the caller falls back to the shared database).
 */
export async function runWithTestDatabases(root, baseUrl) {
  const runId = newRunId();
  try {
    return await runIsolated(root, baseUrl, runId);
  } finally {
    dropRunDatabases(root, baseUrl, runId);
  }
}

/**
 * @param {string} root - repo root.
 * @param {string} baseUrl - base DATABASE_URL.
 * @param {string} runId - run id for the database names.
 * @returns {Promise<{ status: number } | { reason: string }>} see runWithTestDatabases.
 */
async function runIsolated(root, baseUrl, runId) {
  const packages = listTestPackages(root);
  if (packages === undefined) return { reason: 'could not list test packages' };
  const slugs = [...packages.map((p) => p.name), CARGO_SLUG];
  const urls = provisionDatabases(root, baseUrl, slugs, runId);
  if (urls === undefined) return { reason: 'could not provision test databases' };
  const failures = [];
  const failed = await runPackagesParallel(packages, urls, failures);
  if (runCargo(root, urls[CARGO_SLUG]) !== 0) failed.push('cargo');
  // Package output scrolls past before cargo's, so repeat the failures last.
  if (failed.length > 0) {
    process.stderr.write(`${[...new Set(failures)].join('\n')}\nfailed: ${failed.join(', ')}\n`);
  }
  return { status: failed.length > 0 ? FAILURE_STATUS : 0 };
}
