import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'room')`;
const MEMBER_SQL =
  'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)';
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, 'isolated', $3, 'hibernated', 'img-1')`;
const IN_ROOM_SQL = 'SELECT computer.agent_in_room($1, $2, $3) AS yes';
const PENDING_SQL = `INSERT INTO computer.scratch_clear_pending (user_id, vm_id, agent_id, task_id)
  VALUES ($1, $2, $3, $4)`;

const agentA = fixture('A1');
const agentB = fixture('B1');
const outsiderA = fixture('A2');
const roomA = fixture('RA');
const roomB = fixture('RB');
const vmA = fixture('VA');
const vmB = fixture('VB');
const task = fixture('T1');

/** One tenant's user, agent, VM and a room the agent is a member of, inserted as the migrator. */
async function seedTenant(
  c: pg.Client,
  user: string,
  agent: string,
  room: string,
  vm: string,
): Promise<void> {
  await asTenant(c, user);
  await c.query(USER_SQL, [user, `scope-${user}`]);
  await c.query(AGENT_SQL, [agent, user]);
  await c.query(VM_SQL, [vm, user, agent]);
  await c.query(ROOM_SQL, [room, user]);
  await c.query(MEMBER_SQL, [room, user, agent]);
}

/** Seeds tenants A and B (A also owns an agent outside its room), then leaves no tenant set. */
async function seed(c: pg.Client): Promise<void> {
  await seedTenant(c, A, agentA, roomA, vmA);
  await asTenant(c, A);
  await c.query(AGENT_SQL, [outsiderA, A]);
  await seedTenant(c, B, agentB, roomB, vmB);
  await asTenant(c, NO_TENANT);
}

/** Calls the function as computer_service inside `tenant`, then returns to the migrator. */
async function inRoom(
  c: pg.Client,
  tenant: string,
  args: [user: string, agent: string, room: string],
): Promise<boolean | undefined> {
  await asTenant(c, tenant);
  await c.query('SET LOCAL ROLE computer_service');
  const { rows } = await c.query<{ yes: boolean }>(IN_ROOM_SQL, args);
  await c.query('RESET ROLE');
  return rows[0]?.yes;
}

const pendingAgents = async (c: pg.Client): Promise<string[]> =>
  (
    await c.query<{ agent_id: string }>('SELECT agent_id FROM computer.scratch_clear_pending')
  ).rows.map((r) => r.agent_id);

describe.skipIf(!dbUrl)('computer.agent_in_room (0318, integration)', () => {
  it('is true for a live member and false for an agent outside the room', async () => {
    await inTx(async (c) => {
      await seed(c);
      expect(await inRoom(c, A, [A, agentA, roomA])).toBe(true);
      expect(await inRoom(c, A, [A, outsiderA, roomA])).toBe(false);
    });
  });

  it("never answers for another user's room, whatever user id or tenant is passed", async () => {
    await inTx(async (c) => {
      await seed(c);
      expect(await inRoom(c, A, [A, agentB, roomB])).toBe(false);
      expect(await inRoom(c, A, [B, agentB, roomB])).toBe(false);
      expect(await inRoom(c, B, [A, agentA, roomA])).toBe(false);
      expect(await inRoom(c, NO_TENANT, [A, agentA, roomA])).toBe(false);
    });
  });

  it('is false once the member is removed', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      await c.query('DELETE FROM runtime.room_member WHERE room_id = $1', [roomA]);
      expect(await inRoom(c, A, [A, agentA, roomA])).toBe(false);
    });
  });

  it('is false for an archived room', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [roomA]);
      expect(await inRoom(c, A, [A, agentA, roomA])).toBe(false);
    });
  });
});

describe.skipIf(!dbUrl)('computer.scratch_clear_pending (0318, integration)', () => {
  it('hides and protects the wipes owed to user A from user B (RLS)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await asTenant(c, A);
      await c.query(PENDING_SQL, [A, vmA, agentA, task]);
      await asTenant(c, B);
      expect(await pendingAgents(c)).toEqual([]);
      expect((await c.query('DELETE FROM computer.scratch_clear_pending')).rowCount).toBe(0);
      const forA = [A, vmA, agentA, fixture('T2')];
      await expectDenied(c, PENDING_SQL, forA, PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, NO_TENANT);
      expect(await pendingAgents(c)).toEqual([]);
      await asTenant(c, A);
      expect(await pendingAgents(c)).toEqual([agentA]);
    });
  });

  it('holds one wipe per agent and task, and drops it with its VM', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await asTenant(c, A);
      await c.query(PENDING_SQL, [A, vmA, agentA, task]);
      await expectDenied(c, PENDING_SQL, [A, vmA, agentA, task], PG_UNIQUE_VIOLATION);
      await c.query('DELETE FROM computer.vm WHERE id = $1', [vmA]);
      expect(await pendingAgents(c)).toEqual([]);
    });
  });
});
