import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const PG_CHECK_VIOLATION = '23514';
const MIGRATION_FILE = '0093_destination_gate.sql';
const BAD_HOSTS = ['*.example.com', '*', 'Example.com', 'example.com.', '', 'a b.com', '.com'];
const ALLOW_SQL =
  'INSERT INTO policy.destination_allow (user_id, agent_id, host, source) VALUES ($1, $2, $3, $4)';
const BUNDLE_SQL =
  'INSERT INTO policy.destination_bundle (user_id, name, hosts) VALUES ($1, $2, $3)';
const GRANT_SQL =
  "INSERT INTO policy.run_grant (user_id, agent_id, run_id, host, tool_class, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')";
const PURGE_AGENT_SQL = 'SELECT registry.purge_agent($1, $2) AS outcome';

describe.skipIf(!dbUrl)('destination gate storage (0093, integration)', () => {
  const agent = fixture('DG1');
  const otherAgent = fixture('DG2');

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });

  it('refuses a wildcard or malformed host in all three tables', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      for (const host of BAD_HOSTS) {
        await expectDenied(c, ALLOW_SQL, [A, null, host, 'user'], PG_CHECK_VIOLATION);
        await expectDenied(c, BUNDLE_SQL, [A, 'b', ['ok.example.com', host]], PG_CHECK_VIOLATION);
        await expectDenied(c, GRANT_SQL, [A, agent, 'run1', host, null], PG_CHECK_VIOLATION);
      }
      await expectDenied(c, BUNDLE_SQL, [A, 'empty', []], PG_CHECK_VIOLATION);
    });
  });

  it('requires a run grant to name exactly one of host and tool class', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(GRANT_SQL, [A, agent, 'run1', 'api.example.com', null]);
      await c.query(GRANT_SQL, [A, agent, 'run1', null, 'browser']);
      await expectDenied(c, GRANT_SQL, [A, agent, 'run2', null, null], PG_CHECK_VIOLATION);
      await expectDenied(
        c,
        GRANT_SQL,
        [A, agent, 'run2', 'a.example.com', 'browser'],
        PG_CHECK_VIOLATION,
      );
      await expectDenied(
        c,
        GRANT_SQL,
        [A, agent, 'run1', 'api.example.com', null],
        PG_UNIQUE_VIOLATION,
      );
    });
  });

  it('keeps allowlist entries, bundles and run grants inside their own tenant', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await c.query(ALLOW_SQL, [A, null, 'api.example.com', 'user']);
      await c.query(BUNDLE_SQL, [A, 'mine', ['x.example.com']]);
      await c.query(GRANT_SQL, [A, agent, 'run1', 'api.example.com', null]);
      await expectDenied(
        c,
        ALLOW_SQL,
        [B, null, 'b.example.com', 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        BUNDLE_SQL,
        [B, 'theirs', ['b.example.com']],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        GRANT_SQL,
        [B, agent, 'run1', 'b.example.com', null],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await asTenant(c, B);
      const seen = await c.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM policy.destination_allow)::int
           + (SELECT count(*) FROM policy.run_grant WHERE host = 'api.example.com')::int
           + (SELECT count(*) FROM policy.destination_bundle WHERE name = 'mine')::int AS n`,
      );
      expect(seen.rows[0]?.n).toBe(0);
    });
  });

  it('refuses a bundle with no owner', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE policy_owner');
      await expectDenied(
        c,
        BUNDLE_SQL,
        [null, 'ownerless', ['x.example.com']],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('purges an agent’s allowlist entries and run grants and keeps the rest', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      await asTenant(c, A);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [A, `dg-${A}`]);
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        agent,
        A,
        'archived',
      ]);
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        otherAgent,
        A,
        'active',
      ]);
      await c.query(ALLOW_SQL, [A, agent, 'gone.example.com', 'user']);
      await c.query(ALLOW_SQL, [A, otherAgent, 'kept.example.com', 'user']);
      await c.query(ALLOW_SQL, [A, null, 'all.example.com', 'user']);
      await c.query(GRANT_SQL, [A, agent, 'run1', 'gone.example.com', null]);
      await c.query(GRANT_SQL, [A, otherAgent, 'run1', 'kept.example.com', null]);
      await c.query('SET LOCAL ROLE registry_service');
      const out = await c.query<{ outcome: string }>(PURGE_AGENT_SQL, [agent, fixture('DE1')]);
      expect(out.rows[0]?.outcome).toBe('deleted');
      await c.query('RESET ROLE');
      const left = await c.query<{ hosts: string[]; grants: string[] }>(
        `SELECT (SELECT array_agg(host ORDER BY host) FROM policy.destination_allow WHERE user_id = $1) AS hosts,
                (SELECT array_agg(host) FROM policy.run_grant WHERE user_id = $1) AS grants`,
        [A],
      );
      expect(left.rows[0]).toEqual({
        hosts: ['all.example.com', 'kept.example.com'],
        grants: ['kept.example.com'],
      });
    });
  });
});
