import pg from 'pg';
import { expect } from 'vitest';
import { migrate } from '../migrate.js';

/** Shared helpers for the DB-gated migration tests. */
export const dbUrl = process.env['DATABASE_URL'] ?? '';
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_BODY_LENGTH = 25;
export const ULID_LENGTH = 26;
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_INSUFFICIENT_PRIVILEGE = '42501';
export const A = '0'.repeat(ULID_BODY_LENGTH) + 'K';
export const B = '0'.repeat(ULID_BODY_LENGTH) + 'M';
/** ULID-shaped id so fixture rows stay inside the 128-bit primary-key domain. */
export const fixture = (suffix: string): string => '0'.repeat(ULID_LENGTH - suffix.length) + suffix;

/** A fresh valid ULID (first char 0 keeps it within 128 bits). */
export function randomUlid(): string {
  let out = '0';
  for (let i = 0; i < ULID_BODY_LENGTH; i += 1) {
    out += CROCKFORD[Math.floor(Math.random() * CROCKFORD.length)];
  }
  return out;
}

/** Run `fn` on a migrated connection inside a transaction that is always rolled back. */
export async function inTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  await migrate(dbUrl);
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
