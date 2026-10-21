import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0043_computer_action_execution (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0043_computer_action_execution.sql'), 'utf8');

  it('isolates action_execution by tenant and adds the two audit event types', () => {
    expect(sql).toContain('ALTER TABLE computer.action_execution FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS computer.action_execution');
    expect(sql).toContain("'computer.action_executed'");
    expect(sql).toContain("'computer.action_refused'");
    expect(sql).toContain("'computer.settings_changed'");
  });
});
