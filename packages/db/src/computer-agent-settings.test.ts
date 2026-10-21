import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0042_computer_settings_owner (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0042_computer_settings_owner.sql'), 'utf8');

  it('moves the settings write grants from platform_api_computer to computer_service', () => {
    expect(sql).toContain(
      'GRANT SELECT, INSERT, UPDATE ON computer.agent_settings TO computer_service;',
    );
    expect(sql).toContain(
      'REVOKE INSERT, UPDATE ON computer.agent_settings FROM platform_api_computer;',
    );
    expect(sql).toContain('REVOKE INSERT ON event_log.event FROM platform_api_computer;');
    expect(sql).toContain(
      'DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;',
    );
    expect(sql).toContain("'computer.settings_changed'");
  });
});

describe('0037_computer_agent_settings (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0037_computer_agent_settings.sql'), 'utf8');

  it('enables and forces row level security and is re-runnable', () => {
    expect(sql).toContain('ALTER TABLE computer.agent_settings ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE computer.agent_settings FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS computer.agent_settings');
    expect(sql).toContain('DROP POLICY IF EXISTS tenant_isolation ON computer.agent_settings;');
  });
});
