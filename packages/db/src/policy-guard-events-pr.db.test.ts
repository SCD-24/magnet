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

const NEW_TYPE = 'policy.pr_approval_changed';
const GUARD_ROLE = 'magnet_policy_guard';
const POLICY_SQL =
  "SELECT with_check FROM pg_policies WHERE policyname = 'policy_guard_insert_types'";
const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;
/** Every type the Guard could append before 0202 (0108 and 0113); none may be dropped. */
const OLD_TYPES = [
  'policy.decision',
  'policy.dispatch_failed',
  'approval.requested',
  'approval.decided',
  'policy.run_granted',
  'policy.destination_refused',
  'policy.destination_allow_added',
  'policy.destination_allow_removed',
  'policy.destination_bundle_added',
  'policy.destination_bundle_edited',
  'policy.destination_bundle_removed',
  'policy.destination_bundle_allowed',
  'policy.skip_all_changed',
  'policy.agent_override_changed',
  'policy.agent_skip_all_changed',
  'tool.outcome',
];

/** Creates the Guard role when the bootstrap did not, and gives it INSERT, all in the transaction. */
async function ensureGuardRole(c: pg.Client): Promise<boolean> {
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
  return true;
}

async function withCheck(c: pg.Client): Promise<string> {
  const def = await c.query<{ with_check: string }>(POLICY_SQL);
  return def.rows[0]?.with_check ?? '';
}

describe.skipIf(!dbUrl)('policy.pr_approval_changed event policy (0202, integration)', () => {
  it('lists the new type and every earlier one in the migrated policy', async () => {
    await inTx(async (c) => {
      const check = await withCheck(c);
      for (const type of [...OLD_TYPES, NEW_TYPE]) expect(check, type).toContain(`'${type}'`);
      expect(check).toContain("'policy-guard'");
      expect(check).toContain("'system'");
    });
  });

  it('is idempotent: applying it twice leaves the same policy', async () => {
    const sql = readFileSync(resolve(migrationsDir, '0202_pr_approval_audit.sql'), 'utf8');
    await inTx(async (c) => {
      await ensureGuardRole(c);
      await reapplyMigrationSql(c, sql);
      const once = await withCheck(c);
      await reapplyMigrationSql(c, sql);
      expect(await withCheck(c)).toBe(once);
      expect(once.split(`'${NEW_TYPE}'`)).toHaveLength(2);
      for (const type of OLD_TYPES) expect(once, type).toContain(`'${type}'`);
    });
  });

  it('lets the Guard insert the new type; a wrong trust, source or type is refused', async () => {
    await inTx(async (c) => {
      // A bootstrapped Guard role the migrator cannot SET to is checked by the policy text above.
      if (!(await ensureGuardRole(c))) return;
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${GUARD_ROLE}`);
      const rows = [NEW_TYPE, ...OLD_TYPES];
      for (const type of rows) {
        await c.query('SAVEPOINT writer');
        const res = await c.query(INSERT_SQL, [randomUlid(), A, type, 'policy-guard', 'system']);
        expect(res.rowCount, type).toBe(1);
        await c.query('ROLLBACK TO writer');
      }
      const wrongTrust = [randomUlid(), A, NEW_TYPE, 'policy-guard', 'user'];
      await expectDenied(c, INSERT_SQL, wrongTrust, PG_INSUFFICIENT_PRIVILEGE);
      const wrongSource = [randomUlid(), A, NEW_TYPE, 'web-app', 'system'];
      await expectDenied(c, INSERT_SQL, wrongSource, PG_INSUFFICIENT_PRIVILEGE);
      const unlisted = [randomUlid(), A, 'policy.pr_approval_unlisted', 'policy-guard', 'system'];
      await expectDenied(c, INSERT_SQL, unlisted, PG_INSUFFICIENT_PRIVILEGE);
    });
  });
});
