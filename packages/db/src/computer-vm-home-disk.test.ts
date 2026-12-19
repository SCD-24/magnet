import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';

describe('0344_computer_vm_home_disk_placement (static)', () => {
  const sql = readFileSync(
    resolve(migrationsDir, '0344_computer_vm_home_disk_placement.sql'),
    'utf8',
  );

  it('is additive: every column is added IF NOT EXISTS and nothing is dropped or renamed', () => {
    const adds = sql.match(/ADD COLUMN/g) ?? [];
    expect(adds).toHaveLength(5);
    expect(sql.match(/ADD COLUMN IF NOT EXISTS/g)).toHaveLength(5);
    expect(sql).not.toMatch(/DROP COLUMN|DROP TABLE|RENAME|ALTER COLUMN|TRUNCATE|DELETE FROM/);
  });

  it('adds only nullable columns or NOT NULL ones with a constant default', () => {
    expect(sql).toContain('disk_generation bigint NOT NULL DEFAULT 0');
    expect(sql).toContain('lease_epoch bigint NOT NULL DEFAULT 0');
    expect(sql).toMatch(/pinned_node_id text\s+CONSTRAINT/);
    expect(sql).toMatch(/durable_disk_ref text\s+CONSTRAINT/);
    expect(sql).toMatch(/durable_disk_generation bigint\s+CONSTRAINT/);
  });

  it('re-adds its table constraints after dropping them, and sets a lock timeout', () => {
    for (const name of ['vm_durable_disk_pair', 'vm_durable_disk_not_ahead']) {
      expect(sql).toContain(`ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS ${name};`);
      expect(sql).toContain(`ALTER TABLE computer.vm ADD CONSTRAINT ${name}`);
    }
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS vm_pinned_node_idx');
  });

  it('does not touch grants, owners or row level security', () => {
    expect(sql).not.toMatch(/GRANT |REVOKE |OWNER TO|ROW LEVEL SECURITY|POLICY/);
  });
});
