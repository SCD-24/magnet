#!/usr/bin/env node
import console from 'node:console';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const TEST_SUFFIX = '_test';
const MAINTENANCE_DB = 'postgres';
const TEMPLATE_DB = 'template1';
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const PG_DUPLICATE_DATABASE = '42P04';
const MASK = '***';
const COMPOSE_SERVICE = 'postgres';
const ADMIN_ROLE = 'postgres';
const INVALID_URL_MESSAGE =
  'DATABASE_URL is not a valid URL (check that special characters in the credentials are percent-encoded)';
const SCHEME_SEPARATOR = '://';

export function testDatabaseName(name) {
  return name.endsWith(TEST_SUFFIX) ? name : `${name}${TEST_SUFFIX}`;
}

export function parseUrl(url) {
  try {
    return new URL(url);
  } catch {
    throw new Error(INVALID_URL_MESSAGE);
  }
}

export function databaseOf(url) {
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!name) throw new Error('DATABASE_URL has no database name');
  return name;
}

function withDatabase(url, pick) {
  const parsed = parseUrl(url);
  parsed.pathname = `/${encodeURIComponent(pick(databaseOf(parsed)))}`;
  return parsed.toString();
}

export function resolveTestDatabaseUrl(url) {
  return withDatabase(url, testDatabaseName);
}

export function resolveMaintenanceUrl(url) {
  return withDatabase(url, () => MAINTENANCE_DB);
}

export function createDatabaseSql(name) {
  return `CREATE DATABASE "${name.replaceAll('"', '""')}" TEMPLATE ${TEMPLATE_DB}`;
}

function unparsedSecrets(url) {
  const start = url.indexOf(SCHEME_SEPARATOR) + SCHEME_SEPARATOR.length;
  const end = url.lastIndexOf('@');
  if (start < SCHEME_SEPARATOR.length || end <= start) return [];
  const userinfo = url.slice(start, end);
  const colon = userinfo.indexOf(':');
  return colon === -1 ? [userinfo] : [userinfo, userinfo.slice(colon + 1)];
}

function parsedSecrets(password) {
  if (!password) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

export function maskSecrets(text, url) {
  let forms;
  try {
    forms = parsedSecrets(new URL(url).password);
  } catch {
    forms = unparsedSecrets(url);
  }
  return [...new Set(forms)].reduce((out, form) => out.replaceAll(form, MASK), text);
}

export function createDbHint(url) {
  const parsed = parseUrl(url);
  const name = testDatabaseName(databaseOf(parsed));
  const owner = decodeURIComponent(parsed.username);
  return (
    `Cannot create test database '${name}': role '${owner}' lacks CREATEDB. Run once:\n` +
    `  docker compose exec ${COMPOSE_SERVICE} psql -U ${ADMIN_ROLE} -c 'CREATE DATABASE ${name} OWNER ${owner}'`
  );
}

function loadPg() {
  return createRequire(join(here, '..', 'packages', 'db', 'package.json'))('pg');
}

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

function exec(cmd, args, env, cwd) {
  return spawnSync(cmd, args, { cwd, stdio: 'inherit', env }).status ?? 1;
}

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
