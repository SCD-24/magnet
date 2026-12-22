import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrationsDir } from './migrate.js';
import {
  MIGRATION,
  OWNER,
  USER_SQL,
  STATE_SQL,
  ROOM_SQL,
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
  asRole,
  seed,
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
      await c.query('RESET ROLE');
      await asTenant(c, A);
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
      await c.query('UPDATE runtime.room SET archived_at = NULL WHERE id = $1', [roomKept]);
      await put(c, A, room, agentA2, 'in the room');
      await put(c, A, room, null, 'user, in the room');
      await put(c, A, roomKept, agentA2, 'in the active room');
      await put(c, A, threadA2, agentA2, 'in a chat');
      await put(c, B, room, agentB, 'other user, same id');
      await asRole(c, 'platform_api_rooms', A);
      const out = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [room, evt(3)]);
      expect(out.rows[0]?.outcome).toBe('deleted');
      expect(await count(c, A, [room])).toBe(0);
      expect(await count(c, A, [roomKept, threadA2])).toBe(2);
      expect(await count(c, B, [room])).toBe(1);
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
      const sql = readFileSync(resolve(migrationsDir, MIGRATION), 'utf8');
      const before = await snapshot(c);
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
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
