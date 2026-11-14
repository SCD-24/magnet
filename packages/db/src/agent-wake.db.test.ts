import { WAKE_FIRED_EVENT, WAKE_NOTE_MAX_LENGTH } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
/** Epoch seconds of the earliest test deadline. */
const DEADLINE = 1_800_000_000;
/** Page size wide enough for every pending wake a test seeds. */
const PAGE = 10;
/** Keyset start before any real deadline and id. */
const START_DEADLINE = 0;
const START_ID = '';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, 'isolated', $3, 'running', 'img-1')`;
const WAKE_SQL = `INSERT INTO computer.agent_wake
  (id, vm_id, agent_id, user_id, task_id, kind, program_name, note, deadline_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;
const FIRE_SQL = `UPDATE computer.agent_wake SET fired_at = $2, fired_reason = $3 WHERE id = $1`;
const LIST_SQL = 'SELECT * FROM computer.list_pending_wakes($1, $2, $3)';
const EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), 'computer-runtime', 'system')`;

const agentA = fixture('A1');
const agentB = fixture('B1');
const vmA = fixture('VA');
const vmB = fixture('VB');

/** One tenant's user, agent and running VM, inserted as the migrator. */
async function seedTenant(c: pg.Client, user: string, agent: string, vm: string): Promise<void> {
  await asTenant(c, user);
  await c.query(USER_SQL, [user, `wake-${user}`]);
  await c.query(AGENT_SQL, [agent, user]);
  await c.query(VM_SQL, [vm, user, agent]);
}

/** Seeds tenants A and B, then switches to computer_service with no tenant set. */
async function seed(c: pg.Client): Promise<void> {
  await seedTenant(c, A, agentA, vmA);
  await seedTenant(c, B, agentB, vmB);
  await asTenant(c, NO_TENANT);
  await c.query('SET LOCAL ROLE computer_service');
}

/** Inserts one pending timer wake as computer_service in `user`'s tenant; returns its id. */
async function addWake(c: pg.Client, user: string, deadline: number): Promise<string> {
  const id = randomUlid();
  const [agent, vm] = user === A ? [agentA, vmA] : [agentB, vmB];
  await asTenant(c, user);
  await c.query(WAKE_SQL, [id, vm, agent, user, randomUlid(), 'timer', null, 'note', deadline]);
  return id;
}

const visibleIds = async (c: pg.Client): Promise<string[]> =>
  (await c.query<{ id: string }>('SELECT id FROM computer.agent_wake ORDER BY id')).rows.map(
    (r) => r.id,
  );

describe.skipIf(!dbUrl)('computer.agent_wake (0154, integration)', () => {
  it('hides and protects user A wakes from user B (RLS)', async () => {
    await inTx(async (c) => {
      await seed(c);
      const wakeA = await addWake(c, A, DEADLINE);
      expect(await visibleIds(c)).toEqual([wakeA]);
      await asTenant(c, B);
      expect(await visibleIds(c)).toEqual([]);
      const forA = [randomUlid(), vmA, agentA, A, randomUlid(), 'timer', null, 'n', DEADLINE];
      await expectDenied(c, WAKE_SQL, forA, PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, NO_TENANT);
      expect(await visibleIds(c)).toEqual([]);
    });
  });

  it('enforces the note length, the kind and the fired reason (CHECK)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asTenant(c, A);
      const row = (kind: string, note: string) =>
        [randomUlid(), vmA, agentA, A, randomUlid(), kind, null, note, DEADLINE] as unknown[];
      await c.query(WAKE_SQL, row('program', 'n'.repeat(WAKE_NOTE_MAX_LENGTH)));
      const long = row('timer', 'n'.repeat(WAKE_NOTE_MAX_LENGTH + 1));
      await expectDenied(c, WAKE_SQL, long, PG_CHECK_VIOLATION);
      await expectDenied(c, WAKE_SQL, row('command', 'n'), PG_CHECK_VIOLATION);
      const wake = await addWake(c, A, DEADLINE);
      await expectDenied(c, FIRE_SQL, [wake, DEADLINE, 'later'], PG_CHECK_VIOLATION);
      await expectDenied(c, FIRE_SQL, [wake, DEADLINE, null], PG_CHECK_VIOLATION);
      await c.query(FIRE_SQL, [wake, DEADLINE, 'cancelled']);
    });
  });

  it('lists pending wakes of every tenant by deadline through the definer function only', async () => {
    await inTx(async (c) => {
      await seed(c);
      const late = await addWake(c, A, DEADLINE + 2);
      const early = await addWake(c, B, DEADLINE);
      const fired = await addWake(c, A, DEADLINE + 1);
      await c.query(FIRE_SQL, [fired, DEADLINE, 'timeout']);
      await asTenant(c, NO_TENANT);
      const all = await c.query(LIST_SQL, [START_DEADLINE, START_ID, PAGE]);
      expect(all.rows).toEqual([
        {
          id: early,
          user_id: B,
          vm_id: vmB,
          agent_id: agentB,
          kind: 'timer',
          deadline_at: String(DEADLINE),
        },
        {
          id: late,
          user_id: A,
          vm_id: vmA,
          agent_id: agentA,
          kind: 'timer',
          deadline_at: String(DEADLINE + 2),
        },
      ]);
      const next = await c.query<{ id: string }>(LIST_SQL, [DEADLINE, early, PAGE]);
      expect(next.rows.map((r) => r.id)).toEqual([late]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      const args = [START_DEADLINE, START_ID, PAGE];
      await expectDenied(c, LIST_SQL, args, PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('lets computer_service append computer.wake_fired and runtime_service read it across tenants', async () => {
    await inTx(async (c) => {
      await seed(c);
      const id = randomUlid();
      await asTenant(c, A);
      await c.query(EVENT_SQL, [id, A, WAKE_FIRED_EVENT]);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_service');
      await asTenant(c, NO_TENANT);
      const res = await c.query('SELECT type FROM event_log.event WHERE id = $1', [id]);
      expect(res.rows).toEqual([{ type: WAKE_FIRED_EVENT }]);
    });
  });
});
