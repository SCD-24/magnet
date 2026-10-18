import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, expectDenied, fixture, inTx } from './__fixtures__/db.js';

const ARCHIVE_FILE = '0050_agent_archive.sql';
const PG_CHECK_VIOLATION = '23514';

describe('0050_agent_archive (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, ARCHIVE_FILE), 'utf8');

  it('adds archived_at and the status check additively and idempotently, without RLS changes', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS archived_at timestamptz');
    expect(sql).toContain("CHECK (status IS NULL OR status IN ('active', 'paused', 'archived'))");
    expect(sql).toContain('IF NOT EXISTS');
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(sql).not.toMatch(/CREATE POLICY|DROP POLICY|ALTER POLICY/i);
  });

  it('normalizes legacy statuses before the check and restores FORCE RLS after the backfill', () => {
    const lift = sql.indexOf('ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;');
    const normalize = sql.indexOf('SET status = lower(btrim(status))');
    const fallback = sql.indexOf("SET status = 'active'");
    const restore = sql.indexOf('ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;');
    const check = sql.indexOf('ADD CONSTRAINT agent_status_check');
    expect(lift).toBeGreaterThan(-1);
    expect(normalize).toBeGreaterThan(lift);
    expect(fallback).toBeGreaterThan(normalize);
    expect(restore).toBeGreaterThan(fallback);
    expect(check).toBeGreaterThan(restore);
  });
});

describe.skipIf(!dbUrl)('registry.agent archive columns (0050, integration)', () => {
  const user = fixture('AR1');
  const agent = fixture('AR2');

  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, ARCHIVE_FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });

  it('upgrades a pre-0050 database whose agents have legacy statuses (existing volumes)', async () => {
    const legacyUser = fixture('AR3');
    const enabled = fixture('AR4');
    const spaced = fixture('AR5');
    const paused = fixture('AR6');
    await inTx(async (c) => {
      // Back to the pre-0050 shape: no status check, so any text is accepted.
      await c.query('ALTER TABLE registry.agent DROP CONSTRAINT agent_status_check');
      await asTenant(c, legacyUser);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        legacyUser,
        `ar-${legacyUser}`,
      ]);
      const insert = 'INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)';
      await c.query(insert, [enabled, legacyUser, 'enabled']);
      await c.query(insert, [spaced, legacyUser, ' Active ']);
      await c.query(insert, [paused, legacyUser, 'PAUSED']);
      // The migrator runs without a tenant, so the backfill must not depend on app.user_id.
      await asTenant(c, '');
      const sql = readFileSync(resolve(migrationsDir, ARCHIVE_FILE), 'utf8');
      await c.query(sql);
      await c.query(sql);
      await asTenant(c, legacyUser);
      const rows = await c.query<{ id: string; status: string }>(
        'SELECT id, status FROM registry.agent WHERE owner_id = $1 ORDER BY id',
        [legacyUser],
      );
      expect(Object.fromEntries(rows.rows.map((r) => [r.id, r.status]))).toEqual({
        [enabled]: 'active',
        [spaced]: 'active',
        [paused]: 'paused',
      });
      const force = await c.query<{ forced: boolean }>(
        "SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'registry.agent'::regclass",
      );
      expect(force.rows[0]?.forced).toBe(true);
      const check = await c.query(
        "SELECT 1 FROM pg_constraint WHERE conrelid = 'registry.agent'::regclass AND conname = 'agent_status_check'",
      );
      expect(check.rowCount).toBe(1);
    });
  });

  it('accepts active, paused, archived and NULL status and rejects anything else', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `ar-${user}`,
      ]);
      await c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
        agent,
        user,
      ]);
      await c.query(
        "UPDATE registry.agent SET status = 'archived', archived_at = now() WHERE id = $1",
        [agent],
      );
      const row = await c.query<{ status: string; archived: boolean }>(
        'SELECT status, archived_at IS NOT NULL AS archived FROM registry.agent WHERE id = $1',
        [agent],
      );
      expect(row.rows[0]).toEqual({ status: 'archived', archived: true });
      await c.query("UPDATE registry.agent SET status = 'paused' WHERE id = $1", [agent]);
      await c.query('UPDATE registry.agent SET status = NULL WHERE id = $1', [agent]);
      await expectDenied(
        c,
        "UPDATE registry.agent SET status = 'deleted' WHERE id = $1",
        [agent],
        PG_CHECK_VIOLATION,
      );
    });
  });
});
