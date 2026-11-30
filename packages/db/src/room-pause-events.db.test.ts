import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  EVENT_TYPES,
  roomPausedPayloadSchema,
  roomWakeHeldPayloadSchema,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  NO_TENANT,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_RLS_VIOLATION = '42501';
const MIGRATION_FILE = '0279_room_pause.sql';

const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb) ON CONFLICT DO NOTHING`;
const READ_SQL = 'SELECT type FROM event_log.event WHERE id = ANY($1)';
const HISTORY_SQL = 'SELECT id FROM event_log.thread_event_ids($1, NULL, 10)';

const user = fixture('RP1');
const room = fixture('RP2');
const pauseId = fixture('RP3');

const paused = roomPausedPayloadSchema.parse({
  roomId: room,
  threadId: room,
  correlationId: pauseId,
  source: 'user',
});
const held = roomWakeHeldPayloadSchema.parse({
  roomId: room,
  pauseId,
  sourceEventId: fixture('RP4'),
  agentId: fixture('RP5'),
});
/** A user pause resumed with no held agent. */
const resumed = {
  roomId: room,
  threadId: room,
  correlationId: pauseId,
  resumedAgentIds: [],
  skippedAgentIds: [],
};

interface Appended {
  type: string;
  payload: object;
  source: string;
  trust: string;
  owner?: string;
  id?: string;
}

const PAUSED: Appended = {
  type: EVENT_TYPES.roomPaused,
  payload: paused,
  source: 'platform-api',
  trust: 'user',
  id: pauseId,
};
const HELD: Appended = {
  type: EVENT_TYPES.roomWakeHeld,
  payload: held,
  source: 'agent-runtime',
  trust: 'system',
};
const RESUMED: Appended = { ...PAUSED, type: EVENT_TYPES.roomPauseResumed, payload: resumed };

/** Positional args for INSERT_SQL; a fresh id unless the event names one. */
function args(e: Appended): unknown[] {
  const payload = JSON.stringify(e.payload);
  return [e.id ?? randomUlid(), e.owner ?? user, e.type, e.source, e.trust, payload];
}

/** Insert one event as `role`; returns how many rows went in. */
async function appendAs(c: pg.Client, role: string, e: Appended): Promise<number | null> {
  await c.query(`SET LOCAL ROLE ${role}`);
  const res = await c.query(INSERT_SQL, args({ ...e, id: e.id ?? randomUlid() }));
  await c.query('RESET ROLE');
  return res.rowCount;
}

/** Assert `role` is refused every one of `events` by row-level security. */
async function refusedAs(c: pg.Client, role: string, events: Appended[]): Promise<void> {
  await c.query(`SET LOCAL ROLE ${role}`);
  for (const e of events) await expectDenied(c, INSERT_SQL, args(e), PG_RLS_VIOLATION);
  await c.query('RESET ROLE');
}

/** Wrong trust, wrong source and another tenant, each otherwise allowed. */
const forged = (e: Appended): Appended[] => [
  { ...e, id: randomUlid(), trust: 'untrusted' },
  { ...e, id: randomUlid(), source: 'web-app' },
  { ...e, id: randomUlid(), owner: fixture('RP9') },
];

/** Seed the pause, one held wake and the empty resume through their writer roles. */
async function seedPause(c: pg.Client): Promise<string[]> {
  const ids = [pauseId, fixture('RP6'), fixture('RP7')];
  await asTenant(c, user);
  await appendAs(c, 'platform_api_room_events', PAUSED);
  await appendAs(c, 'runtime_service', { ...HELD, id: ids[1] });
  await appendAs(c, 'platform_api_room_events', { ...RESUMED, id: ids[2] });
  return ids;
}

describe.skipIf(!dbUrl)('user room pause events (integration)', () => {
  it('lets platform_api_room_events append room.paused and a resume with no held agent, once', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      expect(await appendAs(c, 'platform_api_room_events', PAUSED)).toBe(1);
      const resume = { ...RESUMED, id: undefined };
      expect(await appendAs(c, 'platform_api_room_events', resume)).toBe(1);
      expect(await appendAs(c, 'platform_api_room_events', resume)).toBe(0);
    });
  });

  it('lets runtime_service append room.wake_held once per pause, source event and agent', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      expect(await appendAs(c, 'runtime_service', HELD)).toBe(1);
      expect(await appendAs(c, 'runtime_service', HELD)).toBe(0);
      for (const key of ['pauseId', 'sourceEventId', 'agentId']) {
        const next = { ...HELD, payload: { ...held, [key]: randomUlid() } };
        expect(await appendAs(c, 'runtime_service', next)).toBe(1);
      }
    });
  });

  it('refuses each type from the other writer, and forged trust, source or tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      const other = { ...PAUSED, id: randomUlid() };
      await refusedAs(c, 'platform_api_room_events', [HELD, ...forged(PAUSED)]);
      await refusedAs(c, 'runtime_service', [other, ...forged(HELD)]);
      await refusedAs(c, 'agent_worker_writer', [other, HELD]);
    });
  });

  it('shows all three to runtime_service under user context, and to the scheduler never', async () => {
    await inTx(async (c) => {
      const ids = await seedPause(c);
      const types = async (role: string): Promise<string[]> => {
        await c.query(`SET LOCAL ROLE ${role}`);
        const res = await c.query<{ type: string }>(READ_SQL, [ids]);
        await c.query('RESET ROLE');
        return res.rows.map((r) => r.type).sort();
      };
      const all = [PAUSED.type, RESUMED.type, HELD.type].sort();
      expect(await types('runtime_service')).toEqual(all);
      await asTenant(c, NO_TENANT);
      expect(await types('scheduler_service')).toEqual([]);
      expect(await types('runtime_service')).toEqual([RESUMED.type]);
    });
  });

  it('returns room.paused in the room thread history', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await appendAs(c, 'platform_api_room_events', PAUSED);
      await c.query('SET LOCAL ROLE platform_api_reader');
      const res = await c.query<{ id: string }>(HISTORY_SQL, [room]);
      expect(res.rows.map((r) => r.id)).toEqual([pauseId]);
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
