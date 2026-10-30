import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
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
const VM_SQL = `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
  VALUES ($1, $2, 'isolated', $3, 'running', 'img-1')`;
const SETTINGS_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, isolated)
  VALUES ($1, $2, true)`;
const PENDING_SQL = `UPDATE computer.vm SET pending_op = $2, pending_until = now() + interval '1 minute'
  WHERE id = $1`;
const EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

const agent = fixture('DA1');
const vmId = fixture('DV1');

/** Seed user A, one owned agent, its isolated VM and its settings row (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `cvd-${A}`]);
  await c.query(AGENT_SQL, [agent, A]);
  await c.query('SET LOCAL ROLE computer_service');
  await c.query(VM_SQL, [vmId, A, agent]);
  await c.query(SETTINGS_SQL, [A, agent]);
  await c.query('RESET ROLE');
}

const event = (suffix: string, type: string, source: string, trust: string): unknown[] => [
  fixture(suffix),
  A,
  type,
  source,
  trust,
];

describe.skipIf(!dbUrl)('computer.vm delete support (0067, integration)', () => {
  it('lets computer_service delete its own VM and settings rows', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const vm = await c.query('DELETE FROM computer.vm WHERE id = $1', [vmId]);
      expect(vm.rowCount).toBe(1);
      const settings = await c.query('DELETE FROM computer.agent_settings WHERE agent_id = $1', [
        agent,
      ]);
      expect(settings.rowCount).toBe(1);
    });
  });

  it('keeps tenant isolation on delete (another tenant deletes nothing)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await asTenant(c, fixture('DOTHER'));
      const vm = await c.query('DELETE FROM computer.vm WHERE id = $1', [vmId]);
      expect(vm.rowCount).toBe(0);
      const settings = await c.query('DELETE FROM computer.agent_settings WHERE agent_id = $1', [
        agent,
      ]);
      expect(settings.rowCount).toBe(0);
    });
  });

  it('denies DELETE on both tables to every other role with computer rights', async () => {
    // Roles granted anything on the computer schema by migrations: platform_api_computer,
    // platform_api_reader, policy_owner (column SELECT on action_execution only).
    for (const role of ['platform_api_computer', 'platform_api_reader', 'policy_owner']) {
      await inTx(async (c) => {
        await seed(c);
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(
          c,
          'DELETE FROM computer.vm WHERE id = $1',
          [vmId],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM computer.agent_settings WHERE agent_id = $1',
          [agent],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      });
    }
  });

  it('accepts pending_op delete and rejects an unknown pending_op', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const ok = await c.query(PENDING_SQL, [vmId, 'delete']);
      expect(ok.rowCount).toBe(1);
      await expectDenied(c, PENDING_SQL, [vmId, 'bogus'], PG_CHECK_VIOLATION);
    });
  });

  it('lets computer_service append computer.deleted and keeps the earlier shapes', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(EVENT_SQL, event('DE1', 'computer.deleted', 'computer-runtime', 'system'));
      await c.query(
        EVENT_SQL,
        event('DE2', 'computer.state_changed', 'computer-runtime', 'system'),
      );
      await c.query(EVENT_SQL, event('DE3', 'shared_file.created', 'agent:a1', 'untrusted'));
    });
  });

  it('still refuses event types and shapes 0043 did not allow', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const bad: unknown[][] = [
        event('DB1', 'computer.vm_deleted', 'computer-runtime', 'system'),
        event('DB2', 'task.completed', 'computer-runtime', 'system'),
        event('DB3', 'computer.deleted', 'computer-runtime', 'untrusted'),
        event('DB4', 'computer.deleted', 'other-service', 'system'),
        event('DB5', 'shared_file.created', 'computer-runtime', 'system'),
      ];
      for (const params of bad) {
        await expectDenied(c, EVENT_SQL, params, PG_INSUFFICIENT_PRIVILEGE);
      }
    });
  });
});
