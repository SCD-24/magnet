import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const ARCHIVE_FILE = '0050_agent_archive.sql';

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
