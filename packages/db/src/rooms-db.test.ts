import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title, lead_agent_id)
  VALUES ($1, $2, $3, $4)`;
const MEMBER_SQL = `INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)`;

const room = fixture('R1');
const a1 = fixture('A1');
const b1 = fixture('B1');
/** Agents a1..a9 (owned by A) get ids derived from this. */
const agentN = (n: number): string => fixture(`AA${n}`);

/** Seed users A and B, agent a1 + nine more for A, and b1 for B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `rm-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  for (let n = 1; n <= 9; n += 1) await c.query(AGENT_SQL, [agentN(n), A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `rm-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

describe('0030_rooms (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0030_rooms.sql'), 'utf8');

  it('enables and forces row level security on both tables', () => {
    for (const t of ['runtime.room', 'runtime.room_member']) {
      expect(sql).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON ${t};`);
    }
  });

  it('is written to be re-runnable', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.room (');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.room_member (');
    expect(sql).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX(?! IF NOT EXISTS)/);
  });
});

describe.skipIf(!dbUrl)('rooms (0030, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0030_rooms.sql'), 'utf8');
      await c.query(sql);
      await c.query(sql);
      const tables = await c.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'runtime' AND table_name IN ('room', 'room_member')
         ORDER BY table_name`,
      );
      expect(tables.rows.map((r) => r.table_name)).toEqual(['room', 'room_member']);
    });
  });

  it('lets platform_api_rooms create a room with a lead member and update it', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Planning', a1]);
      await c.query(MEMBER_SQL, [room, A, a1]);
      await c.query(MEMBER_SQL, [room, A, agentN(1)]);
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query("UPDATE runtime.room_member SET wake = 'all' WHERE room_id = $1", [room]);
      await c.query('UPDATE runtime.room SET title = $2, version = version + 1 WHERE id = $1', [
        room,
        'Renamed',
      ]);
      const row = await c.query<{ title: string; version: number; wake: string }>(
        `SELECT r.title, r.version, m.wake FROM runtime.room r
         JOIN runtime.room_member m ON m.room_id = r.id AND m.agent_id = $2
         WHERE r.id = $1`,
        [room, a1],
      );
      expect(row.rows[0]).toEqual({ title: 'Renamed', version: 2, wake: 'all' });
    });
  });

  it("hides user A's rooms and members from user B", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Mine', a1]);
      await c.query(MEMBER_SQL, [room, A, a1]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      for (const role of ['platform_api_rooms', 'platform_api_reader', 'runtime_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        expect((await c.query('SELECT id FROM runtime.room')).rowCount).toBe(0);
        expect((await c.query('SELECT agent_id FROM runtime.room_member')).rowCount).toBe(0);
        await c.query('RESET ROLE');
      }
      await c.query('SET LOCAL ROLE platform_api_rooms');
      const upd = await c.query("UPDATE runtime.room SET title = 'x' WHERE id = $1", [room]);
      expect(upd.rowCount).toBe(0);
      const del = await c.query('DELETE FROM runtime.room_member WHERE room_id = $1', [room]);
      expect(del.rowCount).toBe(0);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      expect((await c.query('SELECT id FROM runtime.room')).rowCount).toBe(1);
      expect((await c.query('SELECT agent_id FROM runtime.room_member')).rowCount).toBe(1);
    });
  });

  it("rejects adding A's agent to B's room and creating rooms as or for another tenant", async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      const broom = fixture('R2');
      await c.query(ROOM_SQL, [broom, B, 'B room', null]);
      await c.query(MEMBER_SQL, [broom, B, b1]);
      await expectDenied(c, MEMBER_SQL, [broom, B, a1], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, MEMBER_SQL, [broom, A, a1], PG_INSUFFICIENT_PRIVILEGE);
      // A foreign agent cannot be lead, and B cannot create a room as A.
      await expectDenied(c, ROOM_SQL, [fixture('R3'), B, 'x', a1], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, ROOM_SQL, [fixture('R4'), A, 'x', null], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('keeps platform_api_reader and runtime_service read-only', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Mine', null]);
      await c.query(MEMBER_SQL, [room, A, a1]);
      await c.query('RESET ROLE');
      for (const role of ['platform_api_reader', 'runtime_service']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        expect((await c.query('SELECT id FROM runtime.room')).rowCount).toBe(1);
        await expectDenied(c, MEMBER_SQL, [room, A, agentN(1)], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, ROOM_SQL, [fixture('R2'), A, 'x', null], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          "UPDATE runtime.room SET title = 'x' WHERE id = $1",
          [room],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('rejects a 9th agent member and allows exactly 8', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Full', null]);
      for (let n = 1; n <= 8; n += 1) await c.query(MEMBER_SQL, [room, A, agentN(n)]);
      await expectDenied(c, MEMBER_SQL, [room, A, agentN(9)], PG_CHECK_VIOLATION);
      const count = await c.query<{ n: string }>(
        'SELECT count(*) AS n FROM runtime.room_member WHERE room_id = $1',
        [room],
      );
      expect(count.rows[0]?.n).toBe('8');
    });
  });

  it('rejects a lead who is not a member and removing the lead from the room', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Led', a1]);
      await c.query(MEMBER_SQL, [room, A, agentN(1)]);
      // Constraint is deferred: it is checked at commit, or on demand here.
      await expectDenied(c, 'SET CONSTRAINTS ALL IMMEDIATE', [], PG_CHECK_VIOLATION);
    });
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Led', a1]);
      await c.query(MEMBER_SQL, [room, A, a1]);
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query('SET CONSTRAINTS ALL DEFERRED');
      await c.query('DELETE FROM runtime.room_member WHERE room_id = $1 AND agent_id = $2', [
        room,
        a1,
      ]);
      await expectDenied(c, 'SET CONSTRAINTS ALL IMMEDIATE', [], PG_CHECK_VIOLATION);
    });
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await c.query(ROOM_SQL, [room, A, 'Led', a1]);
      await c.query(MEMBER_SQL, [room, A, a1]);
      // Deleting the whole room cascades to the lead's membership without tripping the check.
      await c.query('DELETE FROM runtime.room WHERE id = $1', [room]);
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
    });
  });

  it('rejects a title outside 1..80 characters and an unknown wake mode', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_rooms');
      await expectDenied(c, ROOM_SQL, [room, A, '', null], PG_CHECK_VIOLATION);
      await expectDenied(c, ROOM_SQL, [room, A, 'x'.repeat(81), null], PG_CHECK_VIOLATION);
      await c.query(ROOM_SQL, [room, A, 'x'.repeat(80), null]);
      await expectDenied(
        c,
        `INSERT INTO runtime.room_member (room_id, user_id, agent_id, wake) VALUES ($1, $2, $3, 'bogus')`,
        [room, A, a1],
        PG_CHECK_VIOLATION,
      );
    });
  });
});
