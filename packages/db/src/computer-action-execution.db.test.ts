import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const DECISION_SQL = `INSERT INTO policy.policy_decision
  (id, user_id, agent_id, task_id, action_hash, outcome, stage, reason, decided_at, request_id, tool_ref)
  VALUES ($1, $2, $3, $4, '\\x00', 'allow', 's', 'r', now(), $5, 'computer@1:click')`;
const EXECUTION_SQL = `INSERT INTO computer.action_execution (decision_id, user_id, agent_id, status)
  VALUES ($1, $2, $3, 'executed')`;
const EVENT_INSERT = `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '{}', now(), $4, $5, $6)`;

const a1 = fixture('A1');
const d1 = fixture('D1');
const d2 = fixture('D2');
const t1 = fixture('T1');
const r1 = fixture('R1');
const r2 = fixture('R2');

/** Seed one allow decision for user A and one for user B (as policy_owner). */
async function seed(c: pg.Client): Promise<void> {
  await c.query('SET LOCAL ROLE policy_owner');
  await asTenant(c, A);
  await c.query(DECISION_SQL, [d1, A, a1, t1, r1]);
  await asTenant(c, B);
  await c.query(DECISION_SQL, [d2, B, fixture('B1'), fixture('T2'), r2]);
  await c.query('RESET ROLE');
  await asTenant(c, A);
}

describe.skipIf(!dbUrl)('computer.action_execution (0043, integration)', () => {
  it('lets computer_service read only the current tenant decisions', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const own = await c.query('SELECT id FROM policy.policy_decision');
      expect(own.rows).toEqual([{ id: d1 }]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE computer_service');
      const other = await c.query('SELECT id FROM policy.policy_decision');
      expect(other.rows).toEqual([{ id: d2 }]);
    });
  });

  it('lets computer_service read the decision reason (0171) and no other ungranted column', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      const own = await c.query('SELECT reason FROM policy.policy_decision WHERE id = $1', [d1]);
      expect(own.rows).toEqual([{ reason: 'r' }]);
      await expectDenied(
        c,
        'SELECT stage FROM policy.policy_decision WHERE id = $1',
        [d1],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('re-applies 0171 cleanly, twice in a row', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0171_computer_decision_reason.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('cannot write decisions', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE computer_service');
      await expectDenied(c, DECISION_SQL, [d1, A, a1, t1, r1], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('records a decision once and isolates executions per tenant', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(EXECUTION_SQL, [d1, A, a1]);
      await expectDenied(c, EXECUTION_SQL, [d1, A, a1], PG_UNIQUE_VIOLATION);
      await expectDenied(c, EXECUTION_SQL, [d2, B, a1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE computer_service');
      expect((await c.query('SELECT 1 FROM computer.action_execution')).rowCount).toBe(0);
    });
  });

  it('lets computer_service append only system computer-runtime action events', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      for (const [id, type] of [
        ['E1', 'computer.action_executed'],
        ['E2', 'computer.action_refused'],
        ['E3', 'computer.control_changed'],
      ] as const) {
        await c.query(EVENT_INSERT, [fixture(id), a1, type, A, 'computer-runtime', 'system']);
      }
      for (const [id, type, source, trust] of [
        ['E4', 'computer.action_executed', 'agent-worker', 'system'],
        ['E5', 'computer.action_refused', 'computer-runtime', 'untrusted'],
        ['E6', 'computer.other', 'computer-runtime', 'system'],
      ] as const) {
        await expectDenied(
          c,
          EVENT_INSERT,
          [fixture(id), a1, type, A, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('re-applies 0043 cleanly, twice in a row', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(
        resolve(migrationsDir, '0043_computer_action_execution.sql'),
        'utf8',
      );
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
