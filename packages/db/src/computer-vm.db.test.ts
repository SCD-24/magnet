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

const PG_CHECK_VIOLATION = '23514';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, $3, $4, 'starting', 'img-1')`;
const STATE_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

const a1 = fixture('A1');
const a2 = fixture('A2');
const b1 = fixture('B1');

/** Seed users A and B, agents a1/a2 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `cvm-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await c.query(AGENT_SQL, [a2, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `cvm-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

const countVms = async (c: pg.Client): Promise<number> =>
  Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM computer.vm')).rows[0]?.n);

describe.skipIf(!dbUrl)('computer.vm (0028, integration)', () => {
  it('hides and protects user A rows from user B (RLS)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(VM_SQL, [fixture('1'), A, 'shared', null]);
      expect(await countVms(c)).toBe(1);

      await asTenant(c, B);
      expect(await countVms(c)).toBe(0);
      const upd = await c.query("UPDATE computer.vm SET state = 'failed' WHERE id = $1", [
        fixture('1'),
      ]);
      expect(upd.rowCount).toBe(0);
      await expectDenied(c, VM_SQL, [fixture('2'), A, 'shared', null], PG_INSUFFICIENT_PRIVILEGE);

      await asTenant(c, A);
      const row = await c.query<{ state: string }>('SELECT state FROM computer.vm');
      expect(row.rows.map((r) => r.state)).toEqual(['starting']);
    });
  });

  it('allows one shared VM per user and one isolated VM per agent', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(VM_SQL, [fixture('1'), A, 'shared', null]);
      await expectDenied(c, VM_SQL, [fixture('2'), A, 'shared', null], PG_UNIQUE_VIOLATION);
      await c.query(VM_SQL, [fixture('3'), A, 'isolated', a1]);
      await c.query(VM_SQL, [fixture('4'), A, 'isolated', a2]);
      await expectDenied(c, VM_SQL, [fixture('5'), A, 'isolated', a1], PG_UNIQUE_VIOLATION);
      // Another user's own shared VM is unaffected by A's.
      await asTenant(c, B);
      await c.query(VM_SQL, [fixture('6'), B, 'shared', null]);
    });
  });

  it('requires an agent for isolated VMs and none for shared VMs', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      // RLS WITH CHECK runs before CHECK constraints: an isolated VM without an owned agent
      // is refused there, a shared VM carrying an agent by the vm_kind_agent constraint.
      await expectDenied(c, VM_SQL, [fixture('1'), A, 'isolated', null], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, VM_SQL, [fixture('2'), A, 'shared', a1], PG_CHECK_VIOLATION);
    });
  });

  it('only creates isolated VMs for agents the user owns', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await expectDenied(c, VM_SQL, [fixture('1'), A, 'isolated', b1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query(VM_SQL, [fixture('2'), A, 'isolated', a1]);
    });
  });

  it('defaults shared_enabled to false and version to 1', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(VM_SQL, [fixture('1'), A, 'shared', null]);
      const row = await c.query<{ shared_enabled: boolean; version: number }>(
        'SELECT shared_enabled, version FROM computer.vm',
      );
      expect(row.rows).toEqual([{ shared_enabled: false, version: 1 }]);
    });
  });

  it('lets computer_service list idle VMs across tenants only through list_idle_vms', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(VM_SQL, [fixture('1'), A, 'shared', null]);
      await asTenant(c, B);
      await c.query(VM_SQL, [fixture('2'), B, 'shared', null]);
      await asTenant(c, NO_TENANT);
      expect(await countVms(c)).toBe(0);
      const idle = await c.query<{ id: string }>(
        "SELECT id FROM computer.list_idle_vms('starting', now() + interval '1 hour', 10) ORDER BY id",
      );
      expect(idle.rows.map((r) => r.id)).toEqual([fixture('1'), fixture('2')]);
      const none = await c.query(
        "SELECT id FROM computer.list_idle_vms('starting', now() - interval '1 hour', 10)",
      );
      expect(none.rows).toEqual([]);
    });
  });

  it('lets computer_service insert only state_changed or shared_file event shapes, never mixed', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const ev = (id: string, type: string, source: string, trust: string): unknown[] => [
        fixture(id),
        A,
        type,
        source,
        trust,
      ];
      await c.query(
        STATE_EVENT_SQL,
        ev('E1', 'computer.state_changed', 'computer-runtime', 'system'),
      );
      await c.query(STATE_EVENT_SQL, ev('F1', 'shared_file.created', 'agent:a1', 'untrusted'));
      await c.query(STATE_EVENT_SQL, ev('F2', 'shared_file.deleted', 'agent:a2', 'untrusted'));
      const bad: unknown[][] = [
        ev('E2', 'computer.state_changed', 'computer-runtime', 'untrusted'),
        ev('E3', 'computer.state_changed', 'other-service', 'system'),
        ev('E4', 'task.completed', 'computer-runtime', 'system'),
        ev('E5', 'computer.state_changed', 'agent:a1', 'untrusted'),
        ev('E6', 'shared_file.created', 'computer-runtime', 'system'),
        ev('E7', 'shared_file.created', 'agent:a1', 'system'),
        ev('E8', 'shared_file.created', 'computer-runtime', 'untrusted'),
      ];
      for (const params of bad) {
        await expectDenied(c, STATE_EVENT_SQL, params, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });
});
