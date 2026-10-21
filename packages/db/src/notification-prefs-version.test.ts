import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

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
