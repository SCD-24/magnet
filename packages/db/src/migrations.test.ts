import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate, migrationsDir } from './migrate.js';

const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const all = files.map((f) => readFileSync(resolve(migrationsDir, f), 'utf8')).join('\n');
const tables = [...all.matchAll(/CREATE TABLE IF NOT EXISTS ([\w."]+)/g)].map((m) => m[1] ?? '');
const esc = (t: string): string => t.replace('.', '\\.');

describe('migration SQL (static)', () => {
  it('finds tables', () => {
    expect(tables.length).toBeGreaterThanOrEqual(19);
  });

  it.each(tables)('%s has RLS, policy, owner and tenant column', (table) => {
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

async function probeIsolation(client: pg.Client): Promise<number | null> {
  const a = '0'.repeat(25) + 'A';
  const b = '0'.repeat(25) + 'B';
  await client.query('BEGIN');
  await client.query("SELECT set_config('app.user_id', $1, true)", [b]);
  await client.query('SET LOCAL ROLE history_owner');
  await client.query(
    "INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content) VALUES ($1, $1, $1, 'user', 'x')",
    [b],
  );
  await client.query('RESET ROLE');
  await client.query("SELECT set_config('app.user_id', $1, true)", [a]);
  await client.query('SET LOCAL ROLE rls_probe');
  const res = await client.query('SELECT 1 FROM history.interaction_turn');
  await client.query('ROLLBACK');
  return res.rowCount;
}

describe.skipIf(!process.env['DATABASE_URL'])('migrations (integration)', () => {
  it('is idempotent and enforces tenant isolation', async () => {
    const url = process.env['DATABASE_URL'] ?? '';
    await migrate(url);
    expect(await migrate(url)).toEqual([]);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rls_probe') THEN CREATE ROLE rls_probe NOLOGIN; END IF; END $$",
      );
      await client.query('GRANT USAGE ON SCHEMA history TO rls_probe');
      await client.query('GRANT SELECT ON history.interaction_turn TO rls_probe');
      expect(await probeIsolation(client)).toBe(0);
    } finally {
      await client.end();
    }
  });
});
