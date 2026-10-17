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
} from './__fixtures__/db.js';

describe('0023_notification_prefs_version (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0023_notification_prefs_version.sql'), 'utf8');

  it('adds version and updated_at idempotently', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()');
  });

  it('restates the tenant_isolation policy with an explicit WITH CHECK', () => {
    const policy =
      /CREATE POLICY tenant_isolation ON registry\.agent_notification_prefs\s+USING[\s\S]*?;/.exec(
        sql,
      );
    expect(policy?.[0]).toContain('WITH CHECK');
    expect(sql).toContain(
      'ALTER TABLE registry.agent_notification_prefs FORCE ROW LEVEL SECURITY;',
    );
  });
});

const PG_CHECK_VIOLATION = '23514';
const PREFS_SQL = 'INSERT INTO registry.agent_notification_prefs (agent_id) VALUES ($1)';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')";
const PREFS_ROW_SQL =
  'SELECT version, updated_at, timezone, batch_window_secs FROM registry.agent_notification_prefs WHERE agent_id = $1';

async function seedTwoTenants(c: pg.Client): Promise<{ agentA: string; agentB: string }> {
  const agentA = fixture('1');
  const agentB = fixture('2');
  // RLS on registry rows reads app.user_id, so seed each tenant under its own id.
  await asTenant(c, B);
  await c.query(USER_SQL, [B, 'prefs-b']);
  await c.query(AGENT_SQL, [agentB, B]);
  await asTenant(c, A);
  await c.query(USER_SQL, [A, 'prefs-a']);
  await c.query(AGENT_SQL, [agentA, A]);
  return { agentA, agentB };
}

describe.skipIf(!dbUrl)('0023_notification_prefs_version (integration)', () => {
  const migrationSql = (): string =>
    readFileSync(resolve(migrationsDir, '0023_notification_prefs_version.sql'), 'utf8');

  it('backfills existing rows to version 1 and re-applies as a no-op', async () => {
    await inTx(async (c) => {
      const { agentA } = await seedTwoTenants(c);
      await c.query(
        'ALTER TABLE registry.agent_notification_prefs DROP COLUMN version, DROP COLUMN updated_at',
      );
      await c.query(PREFS_SQL, [agentA]);
      await c.query(migrationSql());
      const first = await c.query<{ version: number; updated_at: Date | null }>(PREFS_ROW_SQL, [
        agentA,
      ]);
      expect(first.rows[0]?.version).toBe(1);
      expect(first.rows[0]?.updated_at).not.toBeNull();
      await c.query(migrationSql());
      const second = await c.query<{ version: number; updated_at: Date | null }>(PREFS_ROW_SQL, [
        agentA,
      ]);
      expect(second.rows).toEqual(first.rows);
    });
  });

  it('defaults a fresh insert to version 1 and rejects version 0', async () => {
    await inTx(async (c) => {
      const { agentA, agentB } = await seedTwoTenants(c);
      await c.query(PREFS_SQL, [agentA]);
      const res = await c.query<{ version: number }>(PREFS_ROW_SQL, [agentA]);
      expect(res.rows[0]?.version).toBe(1);
      await asTenant(c, B);
      await expectDenied(
        c,
        'INSERT INTO registry.agent_notification_prefs (agent_id, version) VALUES ($1, 0)',
        [agentB],
        PG_CHECK_VIOLATION,
      );
    });
  });

  it('isolates prefs per tenant for registry_service, with WITH CHECK on writes', async () => {
    await inTx(async (c) => {
      const { agentB } = await seedTwoTenants(c);
      await asTenant(c, B);
      await c.query(PREFS_SQL, [agentB]);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      const select = 'SELECT agent_id FROM registry.agent_notification_prefs WHERE agent_id = $1';
      expect((await c.query(select, [agentB])).rowCount).toBe(0);
      const update =
        'UPDATE registry.agent_notification_prefs SET batch_window_secs = 120 WHERE agent_id = $1';
      expect((await c.query(update, [agentB])).rowCount).toBe(0);
      await expectDenied(c, PREFS_SQL, [agentB], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('lets registry_service insert, read and update its own agent prefs', async () => {
    await inTx(async (c) => {
      const { agentA } = await seedTwoTenants(c);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(PREFS_SQL, [agentA]);
      const update =
        'UPDATE registry.agent_notification_prefs SET batch_window_secs = 120, version = version + 1 WHERE agent_id = $1';
      expect((await c.query(update, [agentA])).rowCount).toBe(1);
      const res = await c.query<{ version: number; batch_window_secs: number }>(PREFS_ROW_SQL, [
        agentA,
      ]);
      expect(res.rows[0]).toMatchObject({ version: 2, batch_window_secs: 120 });
    });
  });
});
