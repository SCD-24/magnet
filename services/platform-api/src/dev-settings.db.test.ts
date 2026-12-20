import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createPool, migrate } from '@magnet/db';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dispatchDevSettings } from './dev-settings.js';

const databaseUrl = process.env.DATABASE_URL;
const MIGRATION_LOCK_KEY = 7_421_001;
const OWNER_ROLE = 'runtime_owner';
const TEST_ROLE = 'platform_api_dev_settings_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const ROWS_SQL = `SELECT
    coalesce(bool_or(value = 'true') FILTER (WHERE key = 'follow_up'), true) AS follow_up,
    coalesce(max((value #>> '{}')::int) FILTER (WHERE key = 'follow_up_days'), 7)
      AS follow_up_days
  FROM runtime.dev_setting WHERE scope = 'user' AND scope_id = ''
  HAVING count(*) > 0`;
const URL_PATH = '/v1/me/dev-settings';

const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT dev_settings',
  COMMIT: 'RELEASE SAVEPOINT dev_settings',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT dev_settings',
};

function txPool(c: pg.Client): pg.Pool {
  const client = {
    query: (sql: string, params?: unknown[]) => c.query(NESTED[sql] ?? sql, params),
    release: () => undefined,
  };
  const connect = async () => {
    await c.query('RESET ROLE');
    await c.query(`SET LOCAL ROLE ${TEST_ROLE}`);
    return client;
  };
  return { connect } as unknown as pg.Pool;
}

async function rowsOf(c: pg.Client, user: string): Promise<unknown[]> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
  await c.query(`SET LOCAL ROLE ${OWNER_ROLE}`);
  return (await c.query(ROWS_SQL)).rows;
}

async function call(pool: pg.Pool, user: string, method: string, body?: unknown) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), { method, url: URL_PATH }) as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const deps = { pool, nativeDevelopment: true };
  await dispatchDevSettings(deps, user, req, URL_PATH, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as Record<string, unknown>,
  };
}

describe.skipIf(databaseUrl === undefined)('dev-settings routes (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;

  async function planTx(fn: (c: pg.Client, pool: pg.Pool) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await fn(c, txPool(c));
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
  });
  afterAll(async () => {
    await (admin as pg.Pool | undefined)?.end();
  });

  it('answers the defaults without a row and writes nothing for a read', () =>
    planTx(async (c, pool) => {
      const sent = await call(pool, userA, 'GET');
      expect([sent.status, sent.body]).toEqual([200, { follow_up: true, follow_up_days: 7 }]);
      expect(await rowsOf(c, userA)).toEqual([]);
    }));

  it('round-trips each change and leaves the field a body omits as it is', () =>
    planTx(async (c, pool) => {
      const days = await call(pool, userA, 'PUT', { follow_up_days: 30 });
      expect([days.status, days.body]).toEqual([200, { follow_up: true, follow_up_days: 30 }]);
      const off = await call(pool, userA, 'PUT', { follow_up: false });
      expect(off.body).toEqual({ follow_up: false, follow_up_days: 30 });
      expect((await call(pool, userA, 'GET')).body).toEqual({
        follow_up: false,
        follow_up_days: 30,
      });
      expect(await rowsOf(c, userA)).toEqual([{ follow_up: false, follow_up_days: 30 }]);
    }));

  it.each([0, 31])('answers 422 for %i days and stores nothing', (days) =>
    planTx(async (c, pool) => {
      const sent = await call(pool, userA, 'PUT', { follow_up_days: days });
      expect([sent.status, sent.body.code]).toEqual([422, 'invalid_body']);
      expect(await rowsOf(c, userA)).toEqual([]);
    }),
  );

  it('answers 422 for an empty body', () =>
    planTx(async (_c, pool) => {
      expect((await call(pool, userA, 'PUT', {})).status).toBe(422);
    }));

  it('keeps two tenants apart', () =>
    planTx(async (c, pool) => {
      await call(pool, userA, 'PUT', { follow_up: false, follow_up_days: 3 });
      expect((await call(pool, userB, 'GET')).body).toEqual({ follow_up: true, follow_up_days: 7 });
      await call(pool, userB, 'PUT', { follow_up_days: 12 });
      expect((await call(pool, userA, 'GET')).body).toEqual({
        follow_up: false,
        follow_up_days: 3,
      });
      expect(await rowsOf(c, userB)).toEqual([{ follow_up: true, follow_up_days: 12 }]);
    }));
});
