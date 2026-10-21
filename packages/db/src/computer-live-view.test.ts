import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const FILE = '0041_computer_live_view.sql';

describe('0041_computer_live_view (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');

  it('is re-runnable and keeps tenant isolation on both tables', () => {
    for (const t of ['computer.view_ticket_redemption', 'computer.view_session']) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${t}`);
      expect(sql).toContain(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`DROP POLICY IF EXISTS tenant_isolation ON ${t};`);
    }
  });

  it('creates no role', () => {
    expect(sql).not.toMatch(/CREATE ROLE/i);
  });
});
