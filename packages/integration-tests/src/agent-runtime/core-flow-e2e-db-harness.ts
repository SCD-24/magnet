/*
 * Env value rewrite and the stack lock for the core-flow e2e harness (core-flow-e2e-harness.ts).
 * Never imported by production code (excluded from the build).
 */
import type pg from 'pg';

const LOCALHOST_PORT = /(https:\/\/)?localhost:(\d+)/g;

/**
 * Point a Postgres URL on this run's Postgres at this run's database. DATABASE_URL may name
 * a database other than `magnet`, so the manifest's `/magnet` database name must follow it or the real services and the in-process harness use different DBs.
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
 * port; the listeners are plaintext, so an https:// endpoint becomes http://), then a DB URL on this run's Postgres to this run's database.
 * @param value - the manifest value.
 * @param rewrites - manifest port to in-process `host:port`; absent ports stay as they are.
 * @param db - this run's DATABASE_URL.
 */
export function rewriteValue(
  value: string,
  rewrites: Record<string, string | undefined>,
  db: URL,
): string {
  const swapped = value.replace(
    LOCALHOST_PORT,
    (match, https: string | undefined, port: string) => {
      const target = rewrites[port];
      if (target === undefined) return match;
      return https === undefined ? target : `http://${target}`;
    },
  );
  return toRunDatabase(swapped, db);
}

/** Key of the session advisory lock that serializes core-flow stacks sharing one database. */
const STACK_LOCK_KEY = 'magnet-core-flow-e2e-stack';

/**
 * Hold the core-flow stack lock until the returned closer runs. Every stack runs the real
 * runtime's subscribers, which share the router cursors and claim any matching event in the
 * database, so two test files booting stacks in parallel would route (and run) each other's
 * room replies and tasks. Serializing them across vitest workers keeps each test's events on
 * its own stack.
 * @param admin - a pool on this run's database; one of its connections holds the lock.
 * @returns a closer that releases the lock and its connection.
 */
export async function holdStackLock(admin: pg.Pool): Promise<() => Promise<void>> {
  const conn = await admin.connect();
  try {
    await conn.query('SELECT pg_advisory_lock(hashtext($1))', [STACK_LOCK_KEY]);
  } catch (error) {
    conn.release(true);
    throw error;
  }
  return async () => {
    try {
      await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [STACK_LOCK_KEY]);
    } finally {
      conn.release(true);
    }
  };
}
