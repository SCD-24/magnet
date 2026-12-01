import pg from 'pg';
import { expect } from 'vitest';
import { MIGRATION_LOCK_KEY, migrate } from '../migrate.js';
import type { SharedObjectStore } from '../shared-files-core.js';

/** Shared helpers for the DB-gated migration tests. */
export const dbUrl = process.env['DATABASE_URL'] ?? '';
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_BODY_LENGTH = 25;
export const ULID_LENGTH = 26;
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';
export const PG_INSUFFICIENT_PRIVILEGE = '42501';
const SALT_LENGTH = 8;

/** Random Crockford characters. */
function randomChars(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CROCKFORD[Math.floor(Math.random() * CROCKFORD.length)];
  }
  return out;
}

/**
 * Per-test-file salt. Vitest loads this module once per test file (own worker, own module
 * graph), so every file seeds its own ids. Fixed ids shared by files that run in parallel
 * made their uncommitted inserts wait on each other's unique-index entries (registry.user
 * user_pkey), and opposite insert orders formed a lock cycle: "deadlock detected".
 */
const FILE_SALT = randomChars(SALT_LENGTH);

/**
 * ULID-shaped id so fixture rows stay inside the 128-bit primary-key domain. Ids are unique
 * per test file (salt) and still sort by suffix within one file; the leading zeros keep them
 * below any real ULID.
 */
export const fixture = (suffix: string): string =>
  '0'.repeat(ULID_LENGTH - SALT_LENGTH - suffix.length) + FILE_SALT + suffix;
export const A = fixture('K');
export const B = fixture('M');

/** A fresh valid ULID (first char 0 keeps it within 128 bits). */
export function randomUlid(): string {
  return '0' + randomChars(ULID_BODY_LENGTH);
}

/**
 * One migration run per database URL per module instance. Vitest isolates modules per test file,
 * so this is once per file; `migrate` still takes the advisory lock across files running in
 * parallel. A failed run is dropped so the next call retries.
 */
const migrations = new Map<string, Promise<void>>();

function migrateOnce(url: string): Promise<void> {
  let run = migrations.get(url);
  if (!run) {
    run = migrate(url).then(
      () => undefined,
      (error: unknown) => {
        migrations.delete(url);
        throw error;
      },
    );
    migrations.set(url, run);
  }
  return run;
}

/** Run `fn` on a migrated connection inside a transaction that is always rolled back. */
export async function inTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  await migrateOnce(dbUrl);
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}

/**
 * Takes the migration lock for the rest of the transaction `c`. Test files run in parallel
 * against one database. Two of them touching the same catalog rows (GRANTs, DDL, re-applied
 * migrations) raise `tuple concurrently updated` (XX000), and DDL holding a table lock while it
 * waits for this lock deadlocks (40P01) with a file whose migration needs that table. Call it
 * first in the transaction, before the transaction touches any table (reads, writes, DDL or
 * GRANT), since any table lock taken before it can close a deadlock cycle. The transaction-scoped lock is re-entrant
 * and releases itself when `inTx` rolls back or the caller commits.
 */
export async function lockMigrationDdl(c: pg.Client): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
}

/** Re-runs migration SQL inside the transaction `c`, under the migration lock. */
export async function reapplyMigrationSql(c: pg.Client, sql: string): Promise<void> {
  await lockMigrationDdl(c);
  await c.query(sql);
}

/** RLS policies read `app.user_id`, so tests must set it inside the transaction. */
export const asTenant = (c: pg.Client, user: string): Promise<unknown> =>
  c.query("SELECT set_config('app.user_id', $1, true)", [user]);

/**
 * A denied statement aborts the transaction; roll back to a savepoint so later
 * assertions in the same transaction still run.
 */
export async function expectDenied(
  c: pg.Client,
  sql: string,
  params: unknown[],
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT denied');
  await expect(c.query(sql, params)).rejects.toMatchObject({ code });
  await c.query('ROLLBACK TO denied');
}

export const EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), 'test', COALESCE($4, 'system'))`;
export const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id)
  VALUES ($1, $2, $2, 'normal', 0, $3)`;
export const TURN_SQL = `INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content, task_id)
  VALUES ($1, $2, $2, $3, 'x', $4)`;

export const SCHED_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, 'system')`;
export const TRIGGER_SQL = `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec)
  VALUES ($1, $2, $3, 1, 'schedule', '{}')`;
export const NO_TENANT = '';

/** In-memory shared-folder object store recording what is currently held. */
export function memoryStore(): SharedObjectStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    put: (key, body) => {
      objects.set(key, body);
      return Promise.resolve();
    },
    delete: (key) => {
      objects.delete(key);
      return Promise.resolve();
    },
  };
}
