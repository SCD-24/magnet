#!/usr/bin/env node
/**
 * Shared test-database helper for `pnpm test` and `pnpm test:integration`.
 * Service-backed suites never run against the database in DATABASE_URL (the live dev stack's):
 * they run against `<name>_test`, created from template1 when missing and then migrated.
 * CLI (used by the sync wrapper): `DATABASE_URL=... node scripts/test-db.mjs` ensures the test DB.
 */
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
/** Suffix that marks a database as a test database. */
export const TEST_SUFFIX = '_test';
/** Maintenance database used to create the test database. */
const MAINTENANCE_DB = 'postgres';
/** Template the test database is cloned from; it inherits the extensions the init script installs. */
const TEMPLATE_DB = 'template1';
/** SQLSTATE of insufficient_privilege (role lacks CREATEDB). */
const PG_INSUFFICIENT_PRIVILEGE = '42501';
/** SQLSTATE of duplicate_database (a concurrent run created it first). */
const PG_DUPLICATE_DATABASE = '42P04';
/** Replacement for a password in every message. */
const MASK = '***';
/** Compose service and superuser named in the manual-create hint. */
const COMPOSE_SERVICE = 'postgres';
const ADMIN_ROLE = 'postgres';
/** Shown for an unparseable DATABASE_URL; the URL itself is never echoed (it holds the password). */
const INVALID_URL_MESSAGE =
  'DATABASE_URL is not a valid URL (check that special characters in the credentials are percent-encoded)';
/** Separator between scheme and userinfo. */
const SCHEME_SEPARATOR = '://';

/**
 * Name of the test database for a database name.
 * @param {string} name - database name from DATABASE_URL.
 * @returns {string} the name itself when it already ends with `_test`, else `<name>_test`.
 */
export function testDatabaseName(name) {
  return name.endsWith(TEST_SUFFIX) ? name : `${name}${TEST_SUFFIX}`;
}

/**
 * Parse a connection URL without ever exposing it: Node's own error carries the raw input.
 * @param {string} url - connection URL.
 * @returns {URL} parsed URL.
 * @throws {Error} with a fixed message when the URL does not parse.
 */
export function parseUrl(url) {
  try {
    return new URL(url);
  } catch {
    throw new Error(INVALID_URL_MESSAGE);
  }
}

/**
 * Parse a connection URL and return its database name.
 * @param {URL} url - parsed connection URL.
 * @returns {string} decoded database name.
 */
export function databaseOf(url) {
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!name) throw new Error('DATABASE_URL has no database name');
  return name;
}

/**
 * Same URL (credentials and query kept) pointing at another database.
 * @param {string} url - connection URL.
 * @param {(name: string) => string} pick - maps the current database name to the new one.
 * @returns {string} connection URL.
 */
function withDatabase(url, pick) {
  const parsed = parseUrl(url);
  parsed.pathname = `/${encodeURIComponent(pick(databaseOf(parsed)))}`;
  return parsed.toString();
}

/**
 * Connection URL of the test database derived from DATABASE_URL.
 * @param {string} url - DATABASE_URL.
 * @returns {string} URL whose database is `<name>_test` (unchanged when already a test name).
 */
export function resolveTestDatabaseUrl(url) {
  return withDatabase(url, testDatabaseName);
}

/**
 * Connection URL of the server's maintenance database with the same credentials.
 * @param {string} url - DATABASE_URL.
 * @returns {string} URL whose database is `postgres`.
 */
export function resolveMaintenanceUrl(url) {
  return withDatabase(url, () => MAINTENANCE_DB);
}

/**
 * CREATE DATABASE statement with the identifier quoted.
 * @param {string} name - database name.
 * @returns {string} SQL.
 */
export function createDatabaseSql(name) {
  return `CREATE DATABASE "${name.replaceAll('"', '""')}" TEMPLATE ${TEMPLATE_DB}`;
}

/**
 * Password forms to mask for a URL that does not parse: everything between `://` and the last `@`,
 * and the part of it after the first `:`.
 * @param {string} url - connection URL.
 * @returns {string[]} strings to redact, longest first.
 */
function unparsedSecrets(url) {
  const start = url.indexOf(SCHEME_SEPARATOR) + SCHEME_SEPARATOR.length;
  const end = url.lastIndexOf('@');
  if (start < SCHEME_SEPARATOR.length || end <= start) return [];
  const userinfo = url.slice(start, end);
  const colon = userinfo.indexOf(':');
  return colon === -1 ? [userinfo] : [userinfo, userinfo.slice(colon + 1)];
}

/**
 * Password forms to mask for a parsed URL: raw, plus percent-decoded when it decodes.
 * @param {string} password - password as written in the URL.
 * @returns {string[]} strings to redact.
 */
function parsedSecrets(password) {
  if (!password) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

/**
 * Replace the URL's password, raw and percent-decoded, in a message. Never throws: a URL that does
 * not parse is masked from its text.
 * @param {string} text - message that may contain the password.
 * @param {string} url - connection URL holding the password.
 * @returns {string} message with the password masked.
 */
export function maskSecrets(text, url) {
  let forms;
  try {
    forms = parsedSecrets(new URL(url).password);
  } catch {
    forms = unparsedSecrets(url);
  }
  return [...new Set(forms)].reduce((out, form) => out.replaceAll(form, MASK), text);
}

/**
 * The one command that creates the test database by hand.
 * @param {string} url - DATABASE_URL.
 * @returns {string} message naming the command; carries no password.
 */
export function createDbHint(url) {
  const parsed = parseUrl(url);
  const name = testDatabaseName(databaseOf(parsed));
  const owner = decodeURIComponent(parsed.username);
  return (
    `Cannot create test database '${name}': role '${owner}' lacks CREATEDB. Run once:\n` +
    `  docker compose exec ${COMPOSE_SERVICE} psql -U ${ADMIN_ROLE} -c 'CREATE DATABASE ${name} OWNER ${owner}'`
  );
}

/**
 * Load `pg` from the db package (the repo root does not depend on it).
 * @returns {typeof import('pg')} the pg module.
 */
function loadPg() {
  return createRequire(join(here, '..', 'packages', 'db', 'package.json'))('pg');
}

/**
 * Create the test database from template1 when it does not exist.
 * @param {string} url - DATABASE_URL (any database on the server).
 * @returns {Promise<void>} resolves when the test database exists.
 * @throws {Error} naming the manual command when the role lacks CREATEDB.
 */
export async function ensureTestDatabase(url) {
  const name = testDatabaseName(databaseOf(parseUrl(url)));
  const admin = new (loadPg().Client)({ connectionString: resolveMaintenanceUrl(url) });
  await admin.connect();
  try {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) await admin.query(createDatabaseSql(name));
  } catch (error) {
    if (error?.code === PG_DUPLICATE_DATABASE) return;
    if (error?.code === PG_INSUFFICIENT_PRIVILEGE) throw new Error(createDbHint(url));
    throw error;
  } finally {
    await admin.end();
  }
}

/**
 * Run a command with inherited stdio.
 * @param {string} cmd - executable.
 * @param {string[]} args - arguments.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @param {string} cwd - working directory.
 * @returns {number} exit status.
 */
function exec(cmd, args, env, cwd) {
  return spawnSync(cmd, args, { cwd, stdio: 'inherit', env }).status ?? 1;
}

/**
 * Point test processes at the test database: ensure it exists, migrate it, and return the
 * environment with DATABASE_URL replaced. Without DATABASE_URL the environment is returned as is.
 * @param {NodeJS.ProcessEnv} env - base environment.
 * @param {string} root - repository root (cwd of the migration).
 * @returns {{env: NodeJS.ProcessEnv, ok: boolean}} environment for test processes; ok is false (after logging) when preparation failed.
 */
export function prepareTestEnv(env, root) {
  const url = env.DATABASE_URL;
  if (!url) return { env, ok: true };
  let testEnv;
  try {
    testEnv = { ...env, DATABASE_URL: resolveTestDatabaseUrl(url) };
  } catch (error) {
    console.error(error instanceof Error ? error.message : INVALID_URL_MESSAGE);
    return { env, ok: false };
  }
  const ensured = exec(process.execPath, [fileURLToPath(import.meta.url)], env, root);
  const migrated = ensured === 0 && exec('pnpm', ['db:migrate'], testEnv, root) === 0;
  return { env: testEnv, ok: migrated };
}

/**
 * CLI entry: ensure the test database for DATABASE_URL, printing errors with the password masked.
 * @returns {Promise<number>} exit code.
 */
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL must be set');
    return 1;
  }
  try {
    await ensureTestDatabase(url);
    return 0;
  } catch (error) {
    console.error(maskSecrets(error instanceof Error ? error.message : String(error), url));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
