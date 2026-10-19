/*
 * Env value rewrite for the core-flow e2e harness (core-flow-e2e-harness.ts).
 * Never imported by production code (excluded from the build).
 */

const LOCALHOST_PORT = /localhost:(\d+)/g;

/**
 * Point a Postgres URL on this run's Postgres at this run's database. `pnpm test` hands each
 * package its own migrated copy (run-tests-db.mjs), so the manifest's `/magnet` database name
 * must follow DATABASE_URL or the real services and the in-process harness use different DBs.
 * @param value - an env value, after the host:port rewrite.
 * @param db - this run's DATABASE_URL.
 */
export function toRunDatabase(value: string, db: URL): string {
  const host = `@${db.hostname}:${db.port}`.replace(/[.]/g, '\\.');
  return value.replace(
    new RegExp(`^(postgres(?:ql)?://[^@/]*${host})/[^/?#]*`),
    `$1${db.pathname}`,
  );
}

/**
 * One manifest env value for this run: localhost endpoints to the in-process listeners (by
 * port), then a DB URL on this run's Postgres to this run's database.
 * @param value - the manifest value.
 * @param rewrites - manifest port to in-process `host:port`; absent ports stay as they are.
 * @param db - this run's DATABASE_URL.
 */
export function rewriteValue(
  value: string,
  rewrites: Record<string, string | undefined>,
  db: URL,
): string {
  const swapped = value.replace(LOCALHOST_PORT, (match, port: string) => rewrites[port] ?? match);
  return toRunDatabase(swapped, db);
}
