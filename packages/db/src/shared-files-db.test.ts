import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0026_shared_files (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0026_shared_files.sql'), 'utf8');

  it('forces tenant isolation on computer.shared_file with an explicit WITH CHECK', () => {
    expect(sql).toContain('ALTER TABLE computer.shared_file ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE computer.shared_file FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE computer.shared_file OWNER TO computer_owner;');
    expect(sql).toMatch(/WITH CHECK \(user_id = current_setting\('app\.user_id', true\)\)/);
  });

  it('binds both file roles with RESTRICTIVE insert policies on the event log', () => {
    for (const role of ['platform_api_files', 'computer_service']) {
      expect(sql).toMatch(new RegExp(`AS RESTRICTIVE FOR INSERT TO ${role}`));
    }
    expect(sql).not.toMatch(/GRANT (SELECT|UPDATE|DELETE)[^;]*ON event_log\.event/);
  });
});
