import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { files } from './migrations.fixtures.js';

const all = files.map((f) => readFileSync(resolve(migrationsDir, f), 'utf8')).join('\n');
const tables = [...all.matchAll(/CREATE TABLE IF NOT EXISTS ([\w."]+)/g)].map((m) => m[1] ?? '');
/** Tables that hold no tenant data and intentionally have no RLS. */
// channel_link_code rows exist before any user is known (unlinked sender); only
// registry_service can reach it, and codes are stored hashed (0017).
const NO_RLS_TABLES = ['runtime.subscription_cursor', 'registry.channel_link_code'];
const tenantTables = tables.filter((t) => !NO_RLS_TABLES.includes(t));
const esc = (t: string): string => t.replace('.', '\\.');

describe('migration SQL (static)', () => {
  it('finds tables', () => {
    expect(tables.length).toBeGreaterThanOrEqual(19);
  });

  it.each(tenantTables)('%s has RLS, policy, owner and tenant column', (table) => {
    expect(all).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
    expect(all).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
    expect(all).toMatch(new RegExp(`ALTER TABLE ${esc(table)} OWNER TO \\w+_owner;`));
    expect(all).toMatch(new RegExp(`CREATE POLICY \\w+ ON ${esc(table)}\\s+USING`));
    expect(all).toMatch(new RegExp(`ON ${esc(table)}\\s+USING \\(.*(user_id|owner_id|id) `, 's'));
  });

  it('makes the event log append-only', () => {
    expect(all).toContain('BEFORE UPDATE OR DELETE ON event_log.event');
    expect(all).toContain('REVOKE UPDATE, DELETE, TRUNCATE ON event_log.event FROM PUBLIC');
  });

  it('has no passwords or login roles', () => {
    expect(all).not.toMatch(/PASSWORD/i);
    expect(all.replace(/NOLOGIN/g, '')).not.toMatch(/LOGIN/i);
  });

  it('defines interaction_turn and all schemas', () => {
    expect(tables).toContain('history.interaction_turn');
    const schemas = ['registry', 'tools', 'policy', 'runtime', 'scheduling'];
    for (const s of [...schemas, 'event_log', 'history', 'memory']) {
      expect(all).toContain(`CREATE SCHEMA IF NOT EXISTS ${s};`);
    }
  });
});
