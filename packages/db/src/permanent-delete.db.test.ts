import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PURGE_FILE = '0051_agent_room_permanent_delete.sql';
const PURGE_AGENT_SQL = 'SELECT registry.purge_agent($1, $2) AS outcome';
const PURGE_ROOM_SQL = 'SELECT runtime.purge_room($1, $2) AS outcome';

describe.skipIf(!dbUrl)(
  'permanent delete of an archived agent and room (0051, integration)',
  () => {
    const user = fixture('PD1');
    const other = fixture('PD2');
    const agent = fixture('PD3');
    const active = fixture('PD4');
    const room = fixture('PD5');
    const activeRoom = fixture('PD6');
    const requested = fixture('PD7');
    const evt = (n: number): string => fixture(`PE${String(n)}`);

    async function seedUsers(c: pg.Client): Promise<void> {
      for (const u of [user, other]) {
        await asTenant(c, u);
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, `pd-${u}`]);
      }
      await asTenant(c, user);
      for (const [id, status] of [
        [agent, 'archived'],
        [active, 'active'],
        [requested, 'active'],
      ]) {
        await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
          id,
          user,
          status,
        ]);
      }
    }

    it('re-applies cleanly on top of an already migrated database', async () => {
      await inTx(async (c) => {
        const sql = readFileSync(resolve(migrationsDir, PURGE_FILE), 'utf8');
        await reapplyMigrationSql(c, sql);
        await reapplyMigrationSql(c, sql);
      });
    });

    it('purges an archived agent with its definitions, handle and requests, and records agent.deleted', async () => {
      await inTx(async (c) => {
        await lockMigrationDdl(c);
        await seedUsers(c);
        await c.query(
          'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
          [agent, '{}'],
        );
        await c.query(
          "INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ('pd-gone', $1, $2, 'active')",
          [agent, user],
        );
        await c.query(
          "INSERT INTO registry.agent_request (id, user_id, requested_by_agent_id, proposed_spec, reason, status) VALUES ($1, $2, $3, '{}', 'r', 'pending')",
          [fixture('PR1'), user, agent],
        );
        await c.query(
          "INSERT INTO registry.agent_request (id, user_id, requested_by_agent_id, created_agent_id, proposed_spec, reason, status) VALUES ($1, $2, $3, $4, '{}', 'r', 'approved')",
          [fixture('PR2'), user, requested, agent],
        );
        for (const [thread, owner] of [
          [fixture('PS1'), agent],
          [fixture('PS2'), agent],
          [fixture('PS3'), active],
        ]) {
          await c.query(
            `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title, goal, summary)
              VALUES ($1, $2, $3, 'secret title', 'secret goal', 'secret summary')`,
            [thread, user, owner],
          );
        }
        await c.query('SET LOCAL ROLE registry_service');
        const out = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agent, evt(1)]);
        expect(out.rows[0]?.outcome).toBe('deleted');
        await c.query('RESET ROLE');
        const left = await c.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM registry.agent WHERE id = $1)
          + (SELECT count(*) FROM registry.agent_definition WHERE agent_id = $1)
          + (SELECT count(*) FROM registry.handle WHERE agent_id = $1)
          + (SELECT count(*) FROM registry.agent_request WHERE requested_by_agent_id = $1)
          + (SELECT count(*) FROM runtime.thread_state WHERE agent_id = $1) AS n`,
          [agent],
        );
        expect(left.rows[0]?.n).toBe('0');
        const otherState = await c.query('SELECT 1 FROM runtime.thread_state WHERE agent_id = $1', [
          active,
        ]);
        expect(otherState.rows).toHaveLength(1);
        await c.query('SET LOCAL ROLE registry_service');
        const kept = await c.query<{ created: string | null }>(
          'SELECT created_agent_id AS created FROM registry.agent_request WHERE id = $1',
          [fixture('PR2')],
        );
        expect(kept.rows[0]?.created).toBeNull();
        await c.query('RESET ROLE');
        const ev = await c.query<{ type: string; agent_id: string; source: string }>(
          'SELECT type, agent_id, source FROM event_log.event WHERE id = $1',
          [evt(1)],
        );
        expect(ev.rows[0]).toEqual({
          type: 'agent.deleted',
          agent_id: agent,
          source: 'agent-registry',
        });
        const again = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agent, evt(2)]);
        expect(again.rows[0]?.outcome).toBe('not_found');
      });
    });

    it('refuses an active agent, another user’s agent and a direct definition delete', async () => {
      await inTx(async (c) => {
        await seedUsers(c);
        await c.query(
          'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
          [active, '{}'],
        );
        await c.query('SET LOCAL ROLE registry_service');
        const act = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [active, evt(3)]);
        expect(act.rows[0]?.outcome).toBe('not_archived');
        await asTenant(c, other);
        const foreign = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agent, evt(4)]);
        expect(foreign.rows[0]?.outcome).toBe('not_found');
        await asTenant(c, user);
        await expectDenied(
          c,
          'DELETE FROM registry.agent_definition WHERE agent_id = $1',
          [active],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM registry.agent WHERE id = $1',
          [agent],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
    });

    it('purges an archived room with its members, agent messages and turns; keeps active and foreign rooms', async () => {
      await inTx(async (c) => {
        await seedUsers(c);
        for (const [id, archived] of [
          [room, 'now()'],
          [activeRoom, 'NULL'],
        ]) {
          await c.query(
            `INSERT INTO runtime.room (id, user_id, title, lead_agent_id, archived_at) VALUES ($1, $2, 'r', $3, ${archived})`,
            [id, user, active],
          );
          await c.query(
            'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)',
            [id, user, active],
          );
          await c.query(
            `INSERT INTO runtime.thread_state (thread_id, user_id, title, goal, summary)
              VALUES ($1, $2, 'secret title', 'secret goal', 'secret summary')`,
            [id, user],
          );
          await c.query(
            `INSERT INTO runtime.room_wake_replayed (user_id, pause_id, source_event_id, agent_id, room_id)
              VALUES ($1, $2, $3, $4, $5)`,
            [user, evt(8), id, active, id],
          );
        }
        await c.query(
          `INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content) VALUES ($1, $2, $3, 'user', 'hi')`,
          [fixture('PT1'), user, room],
        );
        await c.query('SET LOCAL ROLE platform_api_rooms');
        const notArchived = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [
          activeRoom,
          evt(5),
        ]);
        expect(notArchived.rows[0]?.outcome).toBe('not_archived');
        await asTenant(c, other);
        const foreign = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [room, evt(6)]);
        expect(foreign.rows[0]?.outcome).toBe('not_found');
        await asTenant(c, user);
        const out = await c.query<{ outcome: string }>(PURGE_ROOM_SQL, [room, evt(7)]);
        expect(out.rows[0]?.outcome).toBe('deleted');
        await c.query('RESET ROLE');
        const left = await c.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM runtime.room WHERE id = $1)
          + (SELECT count(*) FROM runtime.room_member WHERE room_id = $1)
          + (SELECT count(*) FROM history.interaction_turn WHERE thread_id = $1)
          + (SELECT count(*) FROM runtime.thread_state WHERE thread_id = $1)
          + (SELECT count(*) FROM runtime.room_wake_replayed WHERE room_id = $1) AS n`,
          [room],
        );
        expect(left.rows[0]?.n).toBe('0');
        const kept = await c.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM runtime.room WHERE id = $1)
          + (SELECT count(*) FROM runtime.thread_state WHERE thread_id = $1)
          + (SELECT count(*) FROM runtime.room_wake_replayed WHERE room_id = $1) AS n`,
          [activeRoom],
        );
        expect(kept.rows[0]?.n).toBe('3');
        const ev = await c.query<{ type: string }>(
          'SELECT type FROM event_log.event WHERE id = $1',
          [evt(7)],
        );
        expect(ev.rows[0]?.type).toBe('room.deleted');
      });
    });
  },
);
