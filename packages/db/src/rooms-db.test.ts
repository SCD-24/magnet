import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0030_rooms (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0030_rooms.sql'), 'utf8');

  it('enables and forces row level security on both tables', () => {
    for (const t of ['runtime.room', 'runtime.room_member']) {
      expect(sql).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON ${t};`);
    }
  });

  it('is written to be re-runnable', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.room (');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime.room_member (');
    expect(sql).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE (UNIQUE )?INDEX(?! IF NOT EXISTS)/);
  });
});
