import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_CHECK_VIOLATION,
  asTenant,
  dbUrl,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrationsDir } from './migrate.js';
import {
  MIGRATION,
  PURGE_MIGRATION,
  OWNER,
  USER_SQL,
  STATE_SQL,
  ROOM_SQL,
  ARCHIVE_AGENT_SQL,
  ARCHIVE_ROOM_SQL,
  PURGE_AGENT_SQL,
  PURGE_ROOM_SQL,
  DELETE_USER_SQL,
  agentA,
  agentA2,
  agentB,
  threadA,
  threadA2,
  threadB,
  room,
  roomKept,
  evt,
  INSERT_SQL,
  recordId,
  asRole,
  seed,
  archive,
  put,
  count,
  snapshot,
} from './__fixtures__/decision-record.js';

describe.skipIf(!dbUrl)('runtime.decision_record purges (0353, integration)', () => {
  it("purges an archived agent's records and those in its threads, and no others", async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await seed(c);
      await asTenant(c, A);
      await c.query(STATE_SQL, [threadA, A, agentA]);
      await c.query(STATE_SQL, [threadA2, A, agentA2]);
      await put(c, A, threadA, agentA, 'by the agent in its thread');
      await put(c, A, threadA, null, 'by the user in its thread');
      await put(c, A, room, agentA, 'by the agent in a room');
      await put(c, A, threadA2, agentA2, 'another agent, other thread');
      await put(c, A, room, agentA2, 'another agent, same room');
      await put(c, B, threadA, agentB, 'other user, same thread id');
      await archive(c, A, ARCHIVE_AGENT_SQL, agentA);
      await c.query('SET LOCAL ROLE registry_service');
      const out = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agentA, evt(1)]);
      expect(out.rows[0]?.outcome).toBe('deleted');
      expect(await count(c, A, [threadA])).toBe(0);
      expect(await count(c, A, [room])).toBe(1);
      expect(await count(c, A, [threadA2])).toBe(1);
      expect(await count(c, B, [threadA])).toBe(1);
    });
  });

  it('refuses to purge an active agent and leaves its records', async () => {
    await inTx(async (c) => {
      await seed(c);
      await put(c, A, threadA2, agentA2);
      await asRole(c, 'registry_service', A);
      const out = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agentA2, evt(2)]);
      expect(out.rows[0]?.outcome).toBe('not_archived');
      expect(await count(c, A, [threadA2])).toBe(1);
    });
  });

  it("purges an archived room's records, and no others", async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      for (const id of [room, roomKept]) await c.query(ROOM_SQL, [id, A, agentA2]);
      await put(c, A, room, agentA2, 'in the room');
      await put(c, A, room, null, 'user, in the room');
      await put(c, A, roomKept, agentA2, 'in the active room');
      await put(c, A, threadA2, agentA2, 'in a chat');
      await put(c, B, room, agentB, 'other user, same id');
      await archive(c, A, ARCHIVE_ROOM_SQL, room);
      await asRole(c, 'platform_api_rooms', A);
      const out = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [room, evt(3)]);
      expect(out.rows[0]?.outcome).toBe('deleted');
      expect(await count(c, A, [room])).toBe(0);
      expect(await count(c, A, [roomKept, threadA2])).toBe(2);
      expect(await count(c, B, [room])).toBe(1);
    });
  });

  it('refuses a record for an archived agent and keeps one for an active agent', async () => {
    await inTx(async (c) => {
      await seed(c);
      await archive(c, A, ARCHIVE_AGENT_SQL, agentA);
      await asRole(c, 'agent_worker_decision', A);
      await c.query('SAVEPOINT archived');
      await expect(
        c.query(INSERT_SQL, [recordId(), A, threadA, agentA, 'x', []]),
      ).rejects.toMatchObject({
        code: PG_CHECK_VIOLATION,
        constraint: 'decision_record_agent_live',
      });
      await c.query('ROLLBACK TO archived');
      await c.query(INSERT_SQL, [recordId(), A, threadA, agentA2, 'ok', []]);
      expect(await count(c, A, [threadA])).toBe(1);
    });
  });

  it('refuses a record for an archived room, and for a room that was purged', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      for (const id of [room, roomKept]) await c.query(ROOM_SQL, [id, A, agentA2]);
      await put(c, A, room, agentA2, 'while the room stood');
      await archive(c, A, ARCHIVE_ROOM_SQL, room);
      await asRole(c, 'agent_worker_decision', A);
      await c.query('SAVEPOINT archived');
      await expect(
        c.query(INSERT_SQL, [recordId(), A, room, agentA2, 'x', []]),
      ).rejects.toMatchObject({
        code: PG_CHECK_VIOLATION,
        constraint: 'decision_record_room_live',
      });
      await c.query('ROLLBACK TO archived');
      await asRole(c, 'platform_api_rooms', A);
      const out = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [room, evt(8)]);
      expect(out.rows[0]?.outcome).toBe('deleted');
      await asRole(c, 'agent_worker_decision', A);
      await c.query('SAVEPOINT purged');
      await expect(
        c.query(INSERT_SQL, [recordId(), A, room, agentA2, 'x', []]),
      ).rejects.toMatchObject({
        code: PG_CHECK_VIOLATION,
        constraint: 'decision_record_room_live',
      });
      await c.query('ROLLBACK TO purged');
      await c.query(INSERT_SQL, [recordId(), A, roomKept, agentA2, 'an active room', []]);
      await c.query(INSERT_SQL, [recordId(), A, threadA2, agentA2, 'a chat', []]);
      expect(await count(c, A, [room])).toBe(0);
      expect(await count(c, A, [roomKept, threadA2])).toBe(2);
    });
  });

  it("removes a deleted user's records, and no other user's", async () => {
    await inTx(async (c) => {
      for (const user of [A, B]) {
        await asTenant(c, user);
        await c.query(USER_SQL, [user, 'dr-' + user]);
      }
      await c.query('GRANT USAGE ON SCHEMA registry TO runtime_owner');
      await c.query('GRANT SELECT (id, owner_id) ON registry.agent TO runtime_owner');
      await put(c, A, threadA, null);
      await put(c, A, threadA2, null);
      await put(c, B, threadB, null);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query(DELETE_USER_SQL, [A]);
      expect(await count(c, A, [threadA, threadA2])).toBe(0);
      expect(await count(c, B, [threadB])).toBe(1);
    });
  });

  it('applies twice and the second run changes nothing', async () => {
    await inTx(async (c) => {
      const sqls = [MIGRATION, PURGE_MIGRATION].map((f) =>
        readFileSync(resolve(migrationsDir, f), 'utf8'),
      );
      const before = await snapshot(c);
      for (const sql of [...sqls, ...sqls]) await reapplyMigrationSql(c, sql);
      expect(await snapshot(c)).toEqual(before);
      expect(before.some((l) => l.startsWith('policy tenant_isolation'))).toBe(true);
      expect(before.some((l) => l.startsWith('trigger CREATE TRIGGER decision_record_cap'))).toBe(
        true,
      );
      expect(before.filter((l) => l.startsWith('policy'))).toHaveLength(2);
    });
  });

  it('forces row level security and holds no PUBLIC grant', async () => {
    await inTx(async (c) => {
      const flags = await c.query<{ on: boolean; forced: boolean; owner: string }>(
        `SELECT relrowsecurity AS on, relforcerowsecurity AS forced, relowner::regrole::text AS owner
         FROM pg_class WHERE oid = 'runtime.decision_record'::regclass`,
      );
      expect(flags.rows).toEqual([{ on: true, forced: true, owner: OWNER }]);
      const open = await c.query(
        `SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
         WHERE c.oid = 'runtime.decision_record'::regclass AND a.grantee = 0`,
      );
      expect(open.rowCount).toBe(0);
    });
  });
});
