import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0029_routines (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0029_routines.sql'), 'utf8');

  it('enables and forces row level security on scheduling.routine', () => {
    expect(sql).toContain('ALTER TABLE scheduling.routine ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE scheduling.routine FORCE ROW LEVEL SECURITY;');
  });

  it('is written to be re-runnable', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS scheduling.routine');
    expect(sql).toContain('DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine;');
    expect(sql).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/);
  });
});
