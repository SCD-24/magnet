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
  VALUES ($1, $2, $3, $4, '\\x00', 'allow', 's', 'r', now(), $5, 'routines@1:create')`;
const ACTION_SQL = `INSERT INTO scheduling.routine_action (decision_id, user_id, agent_id, result)
  VALUES ($1, $2, $3, $4)`;
/** Every column 0111 grants platform_api_routines on policy.policy_decision. */
const GRANTED_DECISION_READ = `SELECT id, user_id, agent_id, task_id, request_id, tool_ref,
  action_hash, outcome, decided_at, superseded_at FROM policy.policy_decision WHERE id = ANY($1)`;
const UNGRANTED_DECISION_READ = 'SELECT reason FROM policy.policy_decision WHERE id = $1';

const a1 = fixture('A1');
const b1 = fixture('B1');
const d1 = fixture('D1');
const d2 = fixture('D2');
const firstResult = { routineId: fixture('1') };
const replayResult = { routineId: fixture('2') };

/** Seed one allow decision for user A and one for user B (as policy_owner). */
async function seed(c: pg.Client): Promise<void> {
  await c.query('SET LOCAL ROLE policy_owner');
  await asTenant(c, A);
  await c.query(DECISION_SQL, [d1, A, a1, fixture('T1'), fixture('R1')]);
  await asTenant(c, B);
  await c.query(DECISION_SQL, [d2, B, b1, fixture('T2'), fixture('R2')]);
  await c.query('RESET ROLE');
  await asTenant(c, A);
}

/** Switch to `role` as `user`; RESET first so the tenant setting runs as the session user. */
async function as(c: pg.Client, role: string, user: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, user);
  await c.query(`SET LOCAL ROLE ${role}`);
}

describe.skipIf(!dbUrl)('scheduling.routine_action (0111, integration)', () => {
  it('re-applies 0111 cleanly, twice in a row', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0111_routine_owner_api.sql'), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('lets platform_api_routines read only the granted decision columns of its own user', async () => {
    await inTx(async (c) => {
      await seed(c);
      await as(c, 'platform_api_routines', A);
      const own = await c.query<{ id: string }>(GRANTED_DECISION_READ, [[d1, d2]]);
      expect(own.rows.map((r) => r.id)).toEqual([d1]);
      await expectDenied(c, UNGRANTED_DECISION_READ, [d1], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(
        c,
        DECISION_SQL,
        [fixture('D3'), A, a1, fixture('T3'), fixture('R3')],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('records a decision once and keeps the first result for a replay', async () => {
    await inTx(async (c) => {
      await as(c, 'platform_api_routines', A);
      await c.query(ACTION_SQL, [d1, A, a1, firstResult]);
      await expectDenied(c, ACTION_SQL, [d1, A, a1, replayResult], PG_UNIQUE_VIOLATION);
      const row = await c.query<{ result: unknown }>(
        'SELECT result FROM scheduling.routine_action WHERE decision_id = $1',
        [d1],
      );
      expect(row.rows).toEqual([{ result: firstResult }]);
    });
  });

  it('grants platform_api_routines no update or delete on claims', async () => {
    await inTx(async (c) => {
      await as(c, 'platform_api_routines', A);
      await c.query(ACTION_SQL, [d1, A, a1, firstResult]);
      await expectDenied(
        c,
        "UPDATE scheduling.routine_action SET result = '{}' WHERE decision_id = $1",
        [d1],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM scheduling.routine_action WHERE decision_id = $1',
        [d1],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it("hides user A's claims from user B and refuses a claim for another user", async () => {
    await inTx(async (c) => {
      await as(c, 'platform_api_routines', A);
      await c.query(ACTION_SQL, [d1, A, a1, firstResult]);
      await expectDenied(c, ACTION_SQL, [d2, B, b1, firstResult], PG_INSUFFICIENT_PRIVILEGE);
      await as(c, 'platform_api_routines', B);
      const seen = await c.query('SELECT 1 FROM scheduling.routine_action WHERE decision_id = $1', [
        d1,
      ]);
      expect(seen.rowCount).toBe(0);
      // The primary key spans tenants: B cannot claim A's decision id under its own user_id.
      await expectDenied(c, ACTION_SQL, [d1, B, b1, replayResult], PG_UNIQUE_VIOLATION);
    });
  });

  it('denies agent_worker_routines any access to claims', async () => {
    await inTx(async (c) => {
      await as(c, 'agent_worker_routines', A);
      await expectDenied(
        c,
        'SELECT 1 FROM scheduling.routine_action WHERE decision_id = $1',
        [d1],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(c, ACTION_SQL, [d1, A, a1, firstResult], PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
