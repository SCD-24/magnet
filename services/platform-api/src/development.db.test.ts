/**
 * The development settings routes (development.ts) over real Postgres, called as a test role that
 * inherits platform_api_plans and platform_api_reader, like the deployed service role: a round
 * trip at the user and the agent level with the source of each value, a cleared agent key that
 * falls back to the user level, tenants that never see each other's values, and a stale write
 * without a step-up that waits for a concurrent tightening and is refused instead of undoing it.
 *
 * Each test runs in one transaction that is always rolled back and takes the migration lock first,
 * as planTx (packages/db/src/__fixtures__/plan.ts, not exported to this service) does: other test
 * files re-apply the plan migrations, whose DDL locks the plan tables. The routes' own
 * transactions become savepoints. The race test runs two real transactions on two connections
 * instead; it holds the migration lock on a third for its whole run and deletes its rows after.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Client } from '@connectrpc/connect';
import {
  DEV_SETTING_KEYS,
  DEV_SETTINGS,
  onDevSettingKeys,
} from '@magnet/api-contract/dev-settings';
import { createPool, migrate } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STEP_UP_ACR } from './channels.js';
import { dispatchDevelopment } from './development.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const TEST_ROLE = 'platform_api_development_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_plans, platform_api_reader;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const ME_URL = '/v1/me/development';

/** The routes' transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT development',
  COMMIT: 'RELEASE SAVEPOINT development',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT development',
};

/** A pool whose one client is the test transaction, switched to the test role. */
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

/** One request as `user`, with a step-up unless `acr` says otherwise; every agent is the caller's. */
async function call(
  pool: pg.Pool,
  user: string,
  method: string,
  url: string,
  body?: unknown,
  acr = STEP_UP_ACR,
) {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Object.assign(Readable.from(raw), { method, url }) as IncomingMessage;
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const agents = { getAgent: () => Promise.resolve({}) } as unknown as Client<typeof Agents>;
  const deps = { pool, agents, nativeDevelopment: true };
  const authTime = acr === STEP_UP_ACR ? Math.floor(Date.now() / 1000) : undefined;
  const caller = { userId: user, acr, authTime };
  await dispatchDevelopment(deps, caller, req, url, res as unknown as ServerResponse);
  return {
    status: res.writeHead.mock.calls[0]?.[0] as number,
    body: JSON.parse(String(res.end.mock.calls[0]?.[0])) as {
      code?: string;
      values: Record<string, unknown>;
    },
  };
}

describe.skipIf(databaseUrl === undefined)('development routes (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agent = ulid();
  const agentUrl = `/v1/agents/${agent}/development`;
  let admin: pg.Pool;

  /** Runs `fn` in a transaction that takes the migration lock first and is always rolled back. */
  async function planTx(fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await fn(txPool(c));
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
    // The pool is unset when beforeAll failed; teardown must not throw over that setup error.
    await (admin as pg.Pool | undefined)?.end();
  });

  it('answers the defaults without a row, only keys that are on', () =>
    planTx(async (pool) => {
      const sent = await call(pool, userA, 'GET', ME_URL);
      expect(sent.status).toBe(200);
      const expected = Object.fromEntries(
        onDevSettingKeys().map((key) => [
          key,
          { value: DEV_SETTINGS[key].default, source: 'default' },
        ]),
      );
      expect(Object.keys(expected)).toHaveLength(DEV_SETTING_KEYS.length);
      expect(sent.body.values).toEqual(expected);
    }));

  it('round-trips the user level and the agent level with their sources', () =>
    planTx(async (pool) => {
      const me = await call(pool, userA, 'PUT', ME_URL, {
        set: { require_gate: true, follow_up_days: 12 },
      });
      expect(me.status).toBe(200);
      expect(me.body.values['follow_up_days']).toEqual({ value: 12, source: 'user' });
      const put = await call(pool, userA, 'PUT', agentUrl, { set: { require_gate: false } });
      expect(put.body.values['require_gate']).toEqual({ value: false, source: 'agent' });
      const read = await call(pool, userA, 'GET', agentUrl);
      expect(read.body.values['require_gate']).toEqual({ value: false, source: 'agent' });
      expect(read.body.values['follow_up_days']).toEqual({ value: 12, source: 'user' });
      expect(read.body.values['force_with_lease']).toEqual({ value: false, source: 'default' });
      const cleared = await call(pool, userA, 'PUT', agentUrl, { clear: ['require_gate'] });
      expect(cleared.body.values['require_gate']).toEqual({ value: true, source: 'user' });
      const user = await call(pool, userA, 'GET', ME_URL);
      expect(user.body.values['require_gate']).toEqual({ value: true, source: 'user' });
    }));

  it('answers 422 setting_scope for a user-only key on an agent, storing nothing', () =>
    planTx(async (pool) => {
      const sent = await call(pool, userA, 'PUT', agentUrl, { set: { follow_up: false } });
      expect([sent.status, sent.body.code]).toEqual([422, 'setting_scope']);
      const read = await call(pool, userA, 'GET', agentUrl);
      expect(read.body.values['follow_up']).toEqual({ value: true, source: 'default' });
    }));

  it("never shows another user's values", () =>
    planTx(async (pool) => {
      await call(pool, userA, 'PUT', ME_URL, { set: { follow_up: false } });
      await call(pool, userA, 'PUT', agentUrl, { set: { force_with_lease: true } });
      const me = await call(pool, userB, 'GET', ME_URL);
      expect(me.body.values['follow_up']).toEqual({ value: true, source: 'default' });
      const other = await call(pool, userB, 'GET', agentUrl);
      expect(other.body.values['force_with_lease']).toEqual({ value: false, source: 'default' });
      await call(pool, userB, 'PUT', ME_URL, { set: { follow_up_days: 2 } });
      const back = await call(pool, userA, 'GET', ME_URL);
      expect(back.body.values['follow_up']).toEqual({ value: false, source: 'user' });
      expect(back.body.values['follow_up_days']).toEqual({ value: 7, source: 'default' });
    }));

  /** A pool whose every client is its own connection as the test role; `hook` sees each statement
   * before it is sent. The connection is closed on release, so the role never leaks. */
  function rolePool(hook: (sql: string) => Promise<void> = () => Promise.resolve()): pg.Pool {
    const connect = async () => {
      const c = await admin.connect();
      await c.query(`SET ROLE ${TEST_ROLE}`);
      const query = async (sql: string, params?: unknown[]) => {
        await hook(sql);
        return c.query(sql, params);
      };
      return { query, release: () => c.release(true) };
    };
    return { connect } as unknown as pg.Pool;
  }

  /** A promise and the function that resolves it. */
  function latch(): { done: Promise<void>; open: () => void } {
    let open = () => undefined as void;
    const done = new Promise<void>((resolve) => (open = resolve));
    return { done, open };
  }

  it('makes a stale write without a step-up wait for a tightening and refuse to undo it', async () => {
    const lock = await admin.connect();
    const user = ulid();
    const url = `/v1/agents/${ulid()}/development`;
    const commit = latch();
    let tighten: ReturnType<typeof call> | undefined;
    try {
      // Committed transactions here, so the migration lock is held for the session instead.
      await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      const parked = latch();
      // The tightening, with a step-up, parks with its write done and not yet committed.
      tighten = call(
        rolePool(async (sql) => {
          if (sql !== 'COMMIT') return;
          parked.open();
          await commit.done;
        }),
        user,
        'PUT',
        url,
        { set: { require_gate: true } },
      );
      await parked.done;
      // The stale request read require_gate false (the default) before the tightening commits; the
      // tightening commits once the stale one asks for the scope lock (or, unlocked, writes).
      const waits = /pg_advisory_xact_lock|dev_setting_put/;
      const statements = rolePool(async (sql) => {
        if (waits.test(sql)) commit.open();
      });
      const stale = call(statements, user, 'PUT', url, { set: { require_gate: false } }, 'pwd');
      const [tightened, refused] = await Promise.all([tighten, stale]);
      expect(tightened.status).toBe(200);
      expect([refused.status, refused.body.code]).toEqual([403, 'step_up_required']);
      const read = await call(rolePool(), user, 'GET', url);
      expect(read.body.values['require_gate']).toEqual({ value: true, source: 'agent' });
    } finally {
      commit.open();
      // A throwing stale request must not leave the parked transaction, its connection or its
      // row locks open.
      await tighten?.catch(() => undefined);
      await lock.query('BEGIN');
      await lock.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await lock.query('DELETE FROM runtime.dev_setting WHERE user_id = $1', [user]);
      await lock.query('COMMIT');
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  });
});
