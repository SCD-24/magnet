import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { migrate } from './migrate.js';

/** Postgres truncates identifiers beyond this many bytes. */
const MAX_IDENTIFIER_BYTES = 63;
/** Maintenance database used to create and drop the test databases. */
const MAINTENANCE_DB = 'postgres';
/** Slug of the migrated template every test copy is cloned from. */
const TEMPLATE_SLUG = 'template';
/** argv index of the first slug on the CLI (after node and the script path). */
const FIRST_SLUG_INDEX = 2;
/** Postgres SQLSTATE `insufficient_privilege`: DROP ... WITH (FORCE) may not terminate a backend. */
const INSUFFICIENT_PRIVILEGE = '42501';
/** Tries at a forced drop that is refused for a backend the role may not terminate. */
const DROP_ATTEMPTS = 5;
/** Pause between those tries: such a backend (an autovacuum worker) is usually gone by then. */
const DROP_RETRY_MS = 500;
/** Characters LIKE treats specially (plus its escape character), escaped in run prefixes. */
const LIKE_SPECIALS = /[\\_%]/g;

/**
 * Name of a test database derived from the base database.
 * @param baseDb - the base database name.
 * @param slug - suffix; characters outside [a-z0-9_] become underscores.
 * @param runId - optional run id (sanitized like the slug) isolating concurrent runs.
 * @returns `${baseDb}_test_[${runId}_]${slug}`, capped at Postgres's identifier limit.
 */
export function testDbName(baseDb: string, slug: string, runId?: string): string {
  const run = runId === undefined ? '' : `${sanitize(runId)}_`;
  return `${baseDb}_test_${run}${sanitize(slug)}`.slice(0, MAX_IDENTIFIER_BYTES);
}

/** Lower-case a name part and replace characters outside [a-z0-9_]. */
function sanitize(part: string): string {
  return part.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

function withDatabase(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

function baseDatabase(baseUrl: string): string {
  return decodeURIComponent(new URL(baseUrl).pathname.slice(1));
}

async function recreate(admin: pg.Client, name: string, template?: string): Promise<void> {
  const ident = pg.escapeIdentifier(name);
  await admin.query(`DROP DATABASE IF EXISTS ${ident} WITH (FORCE)`);
  const from = template === undefined ? '' : ` TEMPLATE ${pg.escapeIdentifier(template)}`;
  await admin.query(`CREATE DATABASE ${ident}${from}`);
}

/** Two slugs that sanitize or truncate to one name would silently share (and drop) a copy. */
function assertDistinct(names: string[]): void {
  const dup = names.find((name, i) => names.indexOf(name) !== i);
  if (dup !== undefined) throw new Error(`test database name collision: ${dup}`);
}

/**
 * Drop the named test databases (forcing connections closed).
 * @param baseUrl - base DATABASE_URL; its role needs CREATEDB.
 * @param names - database names to drop.
 */
export async function dropDatabases(baseUrl: string, names: string[]): Promise<void> {
  const admin = new pg.Client({ connectionString: withDatabase(baseUrl, MAINTENANCE_DB) });
  await admin.connect();
  try {
    for (const name of names) {
      await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

/**
 * Whether `err` is Postgres refusing DROP DATABASE ... WITH (FORCE) because a connection to it
 * belongs to a role the caller may not terminate (typically an autovacuum worker of a superuser).
 */
function isTerminateDenied(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return (
    e?.code === INSUFFICIENT_PRIVILEGE &&
    typeof e.message === 'string' &&
    e.message.includes('permission denied to terminate process')
  );
}

/**
 * Cleanup drop of one test database. A refusal to terminate a backend is retried a few times and
 * then tolerated with a warning: the leftover database is only scratch data (its name carries the
 * run id), and failing the test run for it would turn a green run red. Any other error is thrown.
 */
async function dropTolerant(admin: pg.Client, name: string): Promise<void> {
  const sql = `DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`;
  for (let attempt = 1; ; attempt++) {
    try {
      await admin.query(sql);
      return;
    } catch (err) {
      if (!isTerminateDenied(err)) throw err;
      if (attempt >= DROP_ATTEMPTS) {
        process.stderr.write(`test-databases: left ${name} in place: ${(err as Error).message}\n`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, DROP_RETRY_MS));
    }
  }
}

/**
 * Drop every database created for one run (its template and copies). A database that cannot be
 * dropped because Postgres refuses to terminate one of its backends is left behind with a warning.
 * @param baseUrl - base DATABASE_URL; its role needs CREATEDB.
 * @param runId - the run id the databases were provisioned with.
 */
export async function dropRunDatabases(baseUrl: string, runId: string): Promise<void> {
  const raw = `${baseDatabase(baseUrl)}_test_${sanitize(runId)}_`;
  // A truncated prefix could be shared by other runs, so refuse rather than over-match.
  if (raw.length >= MAX_IDENTIFIER_BYTES) throw new Error('run prefix exceeds identifier limit');
  const prefix = raw.replace(LIKE_SPECIALS, '\\$&');
  const admin = new pg.Client({ connectionString: withDatabase(baseUrl, MAINTENANCE_DB) });
  await admin.connect();
  try {
    const found = await admin.query('SELECT datname FROM pg_database WHERE datname LIKE $1', [
      `${prefix}%`,
    ]);
    for (const row of found.rows) await dropTolerant(admin, row.datname);
  } finally {
    await admin.end();
  }
}

/**
 * Recreate a migrated template database and clone one copy per slug from it.
 * @param baseUrl - base DATABASE_URL; its role needs CREATEDB.
 * @param slugs - one copy is created for each slug.
 * @param runId - optional run id making the names unique to one run.
 * @returns map of slug to the connection URL of its copy.
 */
export async function prepareTestDatabases(
  baseUrl: string,
  slugs: string[],
  runId?: string,
): Promise<Record<string, string>> {
  const base = baseDatabase(baseUrl);
  const template = testDbName(base, TEMPLATE_SLUG, runId);
  assertDistinct([template, ...slugs.map((slug) => testDbName(base, slug, runId))]);
  const admin = new pg.Client({ connectionString: withDatabase(baseUrl, MAINTENANCE_DB) });
  await admin.connect();
  try {
    await recreate(admin, template);
    await migrate(withDatabase(baseUrl, template));
    const urls: Record<string, string> = {};
    for (const slug of slugs) {
      const name = testDbName(base, slug, runId);
      await recreate(admin, name, template);
      urls[slug] = withDatabase(baseUrl, name);
    }
    return urls;
  } finally {
    await admin.end();
  }
}

/** Value of a CLI flag; a missing value or another flag is a usage error. */
function flagValue(value: string | undefined): string {
  if (value === undefined || value.startsWith('--')) throw new Error('usage: --run needs an id');
  return value;
}

/** Split CLI args into the `--run <id>` value, the `--drop` flag and the slugs. */
function parseArgs(args: string[]): { runId?: string; drop: boolean; slugs: string[] } {
  const slugs: string[] = [];
  let runId: string | undefined;
  let drop = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--run') runId = flagValue(args[++i]);
    else if (arg === '--drop') drop = true;
    else slugs.push(arg);
  }
  return runId === undefined ? { drop, slugs } : { runId, drop, slugs };
}

async function main(): Promise<void> {
  const baseUrl = process.env['DATABASE_URL'];
  const { runId, drop, slugs } = parseArgs(process.argv.slice(FIRST_SLUG_INDEX));
  if (baseUrl && drop && runId && slugs.length === 0) {
    await dropRunDatabases(baseUrl, runId);
    return;
  }
  if (!baseUrl || drop || slugs.length === 0) {
    throw new Error('usage: DATABASE_URL=... test-dbs [--run <id>] <slug>... | --run <id> --drop');
  }
  const urls = await prepareTestDatabases(baseUrl, slugs, runId);
  process.stderr.write(
    `${JSON.stringify({ level: 'info', msg: 'test databases ready', slugs })}\n`,
  );
  process.stdout.write(`${JSON.stringify(urls)}\n`);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error: unknown) => {
    const msg = error instanceof Error ? error.message : 'unknown error';
    process.stderr.write(`${JSON.stringify({ level: 'error', msg })}\n`);
    process.exit(1);
  });
}
