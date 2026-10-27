import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrationsDir } from './migrate.js';
import {
  EVENT_SQL,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_RLS_VIOLATION = '42501';
const PG_RAISE_EXCEPTION = 'P0001';
const PAUSE_TYPE = 'room.pause_resumed';
const PAUSE_FILE = '0063_room_pause_resumed.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb) ON CONFLICT DO NOTHING`;

/** Insert one event as the current role; returns how many rows went in. */
async function append(
  c: pg.Client,
  user: string,
  payload: object,
  type = PAUSE_TYPE,
): Promise<number | null> {
  const res = await c.query(INSERT_SQL, [
    randomUlid(),
    user,
    type,
    'platform-api',
    'user',
    JSON.stringify(payload),
  ]);
  return res.rowCount;
}

describe.skipIf(!dbUrl)('room.pause_resumed event (0063, integration)', () => {
  const user = fixture('PR1');
  const other = fixture('PR2');
  const thread = fixture('PR3');
  const payload = { threadId: thread, correlationId: fixture('PR4') };

  it('lets platform_api_room_events insert one event per (user, threadId, correlationId)', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE platform_api_room_events');
      expect(await append(c, user, payload)).toBe(1);
      expect(await append(c, user, payload)).toBe(0);
      expect(await append(c, user, { ...payload, correlationId: fixture('PR5') })).toBe(1);
      expect(await append(c, user, { ...payload, threadId: fixture('PR6') })).toBe(1);
      await c.query('RESET ROLE');
      const rows = await c.query('SELECT 1 FROM event_log.event WHERE user_id = $1 AND type = $2', [
        user,
        PAUSE_TYPE,
      ]);
      expect(rows.rowCount).toBe(3);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, PAUSE_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('binds only platform_api_room_events, not roles that inherit platform_api_rooms', async () => {
    await inTx(async (c) => {
      const priv = await c.query(
        "SELECT has_table_privilege('platform_api_rooms', 'event_log.event', 'INSERT') AS ok",
      );
      expect(priv.rows[0].ok).toBe(false);
      await asTenant(c, user);
      await c.query(EVENT_SQL, [randomUlid(), user, 'message.received', 'user']);
    });
  });

  it('scopes the once-per-pause key to the user', async () => {
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE platform_api_room_events');
      await asTenant(c, user);
      expect(await append(c, user, payload)).toBe(1);
      await asTenant(c, other);
      expect(await append(c, other, payload)).toBe(1);
    });
  });

  it('refuses other event types and other trust or source', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE platform_api_room_events');
      for (const type of ['room.no_target', 'task.created', 'agent.message']) {
        await expectDenied(
          c,
          INSERT_SQL,
          args(user, type, 'platform-api', 'user'),
          PG_RLS_VIOLATION,
        );
      }
      await expectDenied(
        c,
        INSERT_SQL,
        args(user, PAUSE_TYPE, 'platform-api', 'system'),
        PG_RLS_VIOLATION,
      );
      await expectDenied(
        c,
        INSERT_SQL,
        args(user, PAUSE_TYPE, 'agent-runtime', 'user'),
        PG_RLS_VIOLATION,
      );
    });
  });

  it('refuses an insert for another user (RLS)', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE platform_api_room_events');
      await expectDenied(
        c,
        INSERT_SQL,
        args(other, PAUSE_TYPE, 'platform-api', 'user'),
        PG_RLS_VIOLATION,
      );
    });
  });

  it('keeps the event log append-only', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE platform_api_room_events');
      expect(await append(c, user, payload)).toBe(1);
      const update = "UPDATE event_log.event SET source = 'x' WHERE user_id = $1";
      await expectDenied(c, update, [user], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(
        c,
        'DELETE FROM event_log.event WHERE user_id = $1',
        [user],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await c.query('RESET ROLE');
      await expectDenied(c, update, [user], PG_RAISE_EXCEPTION);
      await expectDenied(
        c,
        'DELETE FROM event_log.event WHERE user_id = $1',
        [user],
        PG_RAISE_EXCEPTION,
      );
    });
  });
});

/** Positional args for INSERT_SQL with a fixed payload. */
function args(user: string, type: string, source: string, trust: string): unknown[] {
  return [
    randomUlid(),
    user,
    type,
    source,
    trust,
    JSON.stringify({ threadId: 'T', correlationId: 'C' }),
  ];
}
