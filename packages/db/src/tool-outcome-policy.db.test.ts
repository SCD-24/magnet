import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_SQL = readFileSync(resolve(migrationsDir, '0113_tool_outcome_events.sql'), 'utf8');
const TOOL_OUTCOME = 'tool.outcome';
const GUARD_ROLE = 'magnet_policy_guard';
const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;

/** Role, source and trust of each writer that may append tool.outcome (its policy's shape). */
const WRITERS = [
  { role: GUARD_ROLE, source: 'policy-guard', trust: 'system' },
  { role: 'computer_service', source: 'computer-runtime', trust: 'system' },
  { role: 'agent_worker_writer', source: 'agent-worker', trust: 'untrusted' },
] as const;
/** Roles that hold INSERT on event_log.event but whose policies do not list tool.outcome. */
const OTHER_ROLES = [
  { role: 'runtime_service', source: 'runtime', trust: 'system' },
  { role: 'scheduler_service', source: 'task-scheduler', trust: 'system' },
  { role: 'event_ingestion_writer', source: 'web-app', trust: 'user' },
] as const;

/**
 * Makes sure the Guard role exists in this transaction (the bootstrap creates it as a plain
 * role) and re-applies 0113 so its policy exists too. False when a bootstrapped role exists
 * that the migrator cannot SET to; the caller then checks the policy definition instead.
 */
async function prepareGuardRole(c: pg.Client): Promise<boolean> {
  await lockMigrationDdl(c);
  await c.query(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${GUARD_ROLE}') THEN
         CREATE ROLE ${GUARD_ROLE} NOLOGIN;
       END IF;
     END $$`,
  );
  const set = await c.query<{ ok: boolean }>(
    `SELECT pg_has_role(current_user, '${GUARD_ROLE}', 'SET') AS ok`,
  );
  if (!set.rows[0]?.ok) return false;
  await c.query(`GRANT USAGE ON SCHEMA event_log TO ${GUARD_ROLE}`);
  await c.query(`GRANT INSERT ON event_log.event TO ${GUARD_ROLE}`);
  await reapplyMigrationSql(c, MIGRATION_SQL);
  return true;
}

describe.skipIf(!dbUrl)('tool.outcome event policies (0113, integration)', () => {
  it('lets each event writer insert tool.outcome with its own source and trust', async () => {
    await inTx(async (c) => {
      const guardReady = await prepareGuardRole(c);
      for (const { role, source, trust } of WRITERS) {
        if (role === GUARD_ROLE && !guardReady) {
          const def = await c.query<{ with_check: string }>(
            "SELECT with_check FROM pg_policies WHERE policyname = 'policy_guard_insert_types'",
          );
          expect(def.rows[0]?.with_check).toContain(`'${TOOL_OUTCOME}'`);
          expect(def.rows[0]?.with_check).toContain(`'${source}'`);
          continue;
        }
        await c.query('SAVEPOINT writer');
        await asTenant(c, A);
        await c.query(`SET LOCAL ROLE ${role}`);
        const res = await c.query(INSERT_SQL, [randomUlid(), A, TOOL_OUTCOME, source, trust]);
        expect(res.rowCount, role).toBe(1);
        await c.query('ROLLBACK TO writer');
      }
    });
  });

  it('refuses tool.outcome from roles whose policy does not list it', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      for (const { role, source, trust } of OTHER_ROLES) {
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(
          c,
          INSERT_SQL,
          [randomUlid(), A, TOOL_OUTCOME, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('keeps each writer narrowed: wrong trust or an unlisted type is still refused', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE agent_worker_writer');
      const wrongTrust = [randomUlid(), A, TOOL_OUTCOME, 'agent-worker', 'system'];
      await expectDenied(c, INSERT_SQL, wrongTrust, PG_INSUFFICIENT_PRIVILEGE);
      const otherType = [randomUlid(), A, 'task.created', 'agent-worker', 'untrusted'];
      await expectDenied(c, INSERT_SQL, otherType, PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE computer_service');
      const wrongSource = [randomUlid(), A, TOOL_OUTCOME, 'runtime', 'system'];
      await expectDenied(c, INSERT_SQL, wrongSource, PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
