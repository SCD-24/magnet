import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const BACKFILL_FILE = '0054_task_definition_version_backfill.sql';

describe('0054_task_definition_version_backfill (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, BACKFILL_FILE), 'utf8');

  it('only fills NULL versions of unfinished tasks, without schema or RLS policy changes', () => {
    expect(sql).toContain('t.definition_version IS NULL');
    expect(sql).toContain('a.active_definition_version IS NOT NULL');
    expect(sql).toContain(
      "t.status IN ('queued', 'running', 'awaiting_approval', 'awaiting_control')",
    );
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(sql).not.toMatch(/CREATE POLICY|DROP POLICY|ALTER POLICY|^\s*(GRANT|REVOKE)\s/im);
  });

  it('restores FORCE RLS on both tables after the backfill', () => {
    const backfill = sql.indexOf('UPDATE runtime.task');
    for (const table of ['runtime.task', 'registry.agent']) {
      const lift = sql.indexOf(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
      const restore = sql.indexOf(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(lift).toBeGreaterThan(-1);
      expect(backfill).toBeGreaterThan(lift);
      expect(restore).toBeGreaterThan(backfill);
    }
  });
});
