import pg from 'pg';
import { expect } from 'vitest';
import { MIGRATION_LOCK_KEY, migrate } from '../migrate.js';
import type { SharedObjectStore } from '../shared-files-core.js';

export const dbUrl = process.env['DATABASE_URL'] ?? '';
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_BODY_LENGTH = 25;
export const ULID_LENGTH = 26;
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';
export const PG_INSUFFICIENT_PRIVILEGE = '42501';
const SALT_LENGTH = 8;

function randomChars(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CROCKFORD[Math.floor(Math.random() * CROCKFORD.length)];
  }
  return out;
}

const FILE_SALT = randomChars(SALT_LENGTH);

export const fixture = (suffix: string): string =>
  '0'.repeat(ULID_LENGTH - SALT_LENGTH - suffix.length) + FILE_SALT + suffix;
export const A = fixture('K');
export const B = fixture('M');

export function randomUlid(): string {
  return '0' + randomChars(ULID_BODY_LENGTH);
}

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

export async function lockMigrationDdl(c: pg.Client): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
}

export async function reapplyMigrationSql(c: pg.Client, sql: string): Promise<void> {
  await lockMigrationDdl(c);
  await c.query(sql);
}

export const asTenant = (c: pg.Client, user: string): Promise<unknown> =>
  c.query("SELECT set_config('app.user_id', $1, true)", [user]);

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
