import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

const PURGE_FILE = '0051_agent_room_permanent_delete.sql';

describe('0051_agent_room_permanent_delete (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, PURGE_FILE), 'utf8');

  it('adds only SECURITY DEFINER purge functions, no table, login role or service-role DELETE grant', () => {
    expect(sql).toContain('FUNCTION registry.purge_agent');
    expect(sql).toContain('FUNCTION runtime.purge_room');
    expect(sql.match(/LANGUAGE plpgsql SECURITY DEFINER/g)).toHaveLength(2);
    expect(sql).toContain('REVOKE ALL ON FUNCTION registry.purge_agent');
    expect(sql).toContain('REVOKE ALL ON FUNCTION runtime.purge_room');
    expect(sql).not.toMatch(/CREATE TABLE|CREATE ROLE|PASSWORD/i);
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*TO[^;]*(registry_service|platform_api)/i);
  });
});
