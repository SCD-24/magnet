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
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const MIGRATION_FILE = '0100_gate_switches.sql';
const SKIP_ALL_MIGRATION_FILE = '0107_agent_skip_all.sql';
const OVERRIDE_SQL =
  'INSERT INTO policy.agent_gate_override (user_id, agent_id, enabled) VALUES ($1, $2, true)';
const SKIP_ALL_SQL = 'INSERT INTO policy.user_skip_all (user_id, enabled) VALUES ($1, true)';
const ALLOW_SQL =
  "INSERT INTO policy.destination_allow (user_id, host, source) VALUES ($1, 'a.example.com', 'user')";
const BUNDLE_SQL =
  "INSERT INTO policy.destination_bundle (user_id, name, hosts) VALUES ($1, 'b', ARRAY['a.example.com'])";
const GRANT_SQL =
  "INSERT INTO policy.run_grant (user_id, agent_id, run_id, host, expires_at) VALUES ($1, $2, 'run1', 'a.example.com', now() + interval '1 hour')";
const GATE_ROWS_SQL = `SELECT (SELECT count(*) FROM policy.destination_allow)::int AS allow,
  (SELECT count(*) FROM policy.destination_bundle)::int AS bundle,
  (SELECT count(*) FROM policy.run_grant)::int AS grants`;
const COUNT_SQL = `SELECT (SELECT count(*) FROM policy.agent_gate_override)::int AS overrides,
  (SELECT count(*) FROM policy.user_skip_all)::int AS skip_all`;

async function seedGateRows(c: pg.Client, user: string, agent: string): Promise<void> {
  await c.query(ALLOW_SQL, [user]);
  await c.query(BUNDLE_SQL, [user]);
  await c.query(GRANT_SQL, [user, agent]);
}

describe.skipIf(!dbUrl)('gate switch storage (0100, integration)', () => {
  const agent = fixture('GS1');
  const otherAgent = fixture('GS2');

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('re-applies the per-agent skip-all column cleanly', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, SKIP_ALL_MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('adds a per-agent skip-all that defaults off and is independent of the override', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      const row = await c.query<{ enabled: boolean; skip_all: boolean }>(
        'INSERT INTO policy.agent_gate_override (user_id, agent_id) VALUES ($1, $2) RETURNING enabled, skip_all',
        [A, agent],
      );
      expect(row.rows[0]).toEqual({ enabled: false, skip_all: false });
      const set = (col: string, v: boolean) =>
        c.query(
          `UPDATE policy.agent_gate_override SET ${col} = $3 WHERE user_id = $1 AND agent_id = $2`,
          [A, agent, v],
        );
      const read = async () =>
        (
          await c.query<{ enabled: boolean; skip_all: boolean }>(
            'SELECT enabled, skip_all FROM policy.agent_gate_override WHERE user_id = $1 AND agent_id = $2',
            [A, agent],
          )
        ).rows[0];
      await set('skip_all', true);
      expect(await read()).toEqual({ enabled: false, skip_all: true });
      await set('enabled', true);
      expect(await read()).toEqual({ enabled: true, skip_all: true });
      await set('skip_all', false);
      expect(await read()).toEqual({ enabled: true, skip_all: false });
    });
  });

  it('defaults both switches to off', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      const override = await c.query<{ enabled: boolean }>(
        'INSERT INTO policy.agent_gate_override (user_id, agent_id) VALUES ($1, $2) RETURNING enabled',
        [A, agent],
      );
      const skipAll = await c.query<{ enabled: boolean }>(
        'INSERT INTO policy.user_skip_all (user_id) VALUES ($1) RETURNING enabled',
        [A],
      );
      expect([override.rows[0]?.enabled, skipAll.rows[0]?.enabled]).toEqual([false, false]);
    });
  });

  it('keeps both switches inside their own tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(OVERRIDE_SQL, [A, agent]);
      await c.query(SKIP_ALL_SQL, [A]);
      await expectDenied(c, OVERRIDE_SQL, [B, agent], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, SKIP_ALL_SQL, [B], PG_INSUFFICIENT_PRIVILEGE);
      await asTenant(c, B);
      const seen = await c.query(COUNT_SQL);
      expect(seen.rows[0]).toEqual({ overrides: 0, skip_all: 0 });
    });
  });

  it('gives no other role write access, and only the purge owner a delete on one table', async () => {
    await inTx(async (c) => {
      const res = await c.query<{ role: string; tbl: string; priv: string }>(
        `SELECT grantee AS role, table_name AS tbl, privilege_type AS priv
           FROM information_schema.role_table_grants
          WHERE table_schema = 'policy'
            AND table_name IN ('agent_gate_override', 'user_skip_all')
            AND grantee NOT IN ('policy_owner')
          ORDER BY 1, 2, 3`,
      );
      expect(res.rows).toEqual([
        { role: 'registry_owner', tbl: 'agent_gate_override', priv: 'DELETE' },
        { role: 'registry_owner', tbl: 'agent_gate_override', priv: 'SELECT' },
      ]);
    });
  });

  it('refuses a write from a service role that is not the Guard', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      await expectDenied(c, OVERRIDE_SQL, [A, agent], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, SKIP_ALL_SQL, [A], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('purges an agent’s override and keeps its sibling’s and the user’s skip-all', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [A, `gs-${A}`]);
      for (const [id, status] of [
        [agent, 'archived'],
        [otherAgent, 'active'],
      ]) {
        await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
          id,
          A,
          status,
        ]);
      }
      await c.query(OVERRIDE_SQL, [A, agent]);
      await c.query(OVERRIDE_SQL, [A, otherAgent]);
      await c.query(SKIP_ALL_SQL, [A]);
      await c.query('SET LOCAL ROLE registry_service');
      const out = await c.query<{ outcome: string }>(
        'SELECT registry.purge_agent($1, $2) AS outcome',
        [agent, fixture('GE1')],
      );
      expect(out.rows[0]?.outcome).toBe('deleted');
      await c.query('RESET ROLE');
      const left = await c.query<{ agent_id: string }>(
        'SELECT agent_id FROM policy.agent_gate_override',
      );
      expect(left.rows).toEqual([{ agent_id: otherAgent }]);
      const seen = await c.query(COUNT_SQL);
      expect(seen.rows[0]).toEqual({ overrides: 1, skip_all: 1 });
    });
  });

  it('removes a deleted user’s rows, leaves another user’s and restores the session', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [A, `gs-${A}`]);
      await c.query(OVERRIDE_SQL, [A, agent]);
      await c.query(SKIP_ALL_SQL, [A]);
      await seedGateRows(c, A, agent);
      await asTenant(c, B);
      await c.query(SKIP_ALL_SQL, [B]);
      await seedGateRows(c, B, otherAgent);
      await asTenant(c, A);
      await c.query('DELETE FROM registry."user" WHERE id = $1', [A]);
      const scope = await c.query<{ scope: string }>(
        "SELECT current_setting('app.user_id', true) AS scope",
      );
      expect(scope.rows[0]?.scope).toBe(A);
      const mine = await c.query(COUNT_SQL);
      expect(mine.rows[0]).toEqual({ overrides: 0, skip_all: 0 });
      const mineGate = await c.query(GATE_ROWS_SQL);
      expect(mineGate.rows[0]).toEqual({ allow: 0, bundle: 0, grants: 0 });
      await asTenant(c, B);
      const theirs = await c.query(COUNT_SQL);
      expect(theirs.rows[0]).toEqual({ overrides: 0, skip_all: 1 });
      const theirGate = await c.query(GATE_ROWS_SQL);
      expect(theirGate.rows[0]).toEqual({ allow: 1, bundle: 1, grants: 1 });
    });
  });
});
