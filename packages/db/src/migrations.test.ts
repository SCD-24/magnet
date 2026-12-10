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
// instance is the one-row server identity (#977, 0245): no user_id, read-only for platform_api_reader.
// instance_license is the one-row license key (#977, 0246): no user_id, only platform_api_license.
// usage_report_log is one row per UTC day of the usage report (#977, 0248): no user_id, only
// platform_api_usage_report.
const NO_RLS_TABLES = [
  'runtime.subscription_cursor',
  'registry.channel_link_code',
  'runtime.instance',
  'runtime.instance_license',
  'runtime.instance_lease',
  'runtime.usage_report_log',
];
/** Tables with RLS but no tenant policy: only their owner role reads or writes them. */
// account_status is reached only through registry_owner SECURITY DEFINER functions (0136), and so is
// first_admin_claim, the one-row local-mode first-administrator claim (0327).
const OWNER_ONLY_TABLES = ['registry.account_status', 'registry.first_admin_claim'];
const tenantTables = tables.filter(
  (t) => !NO_RLS_TABLES.includes(t) && !OWNER_ONLY_TABLES.includes(t),
);
const esc = (t: string): string => t.replace('.', '\\.');

/**
 * Names of the owner-only requirements that `sql` does not meet for `table`: ENABLE and FORCE
 * RLS, an `_owner` role as owner, no PUBLIC grants, and one policy restricted to that owner
 * role whose USING and WITH CHECK both compare current_user to it.
 */
const ownerOnlyFailures = (sql: string, table: string): string[] => {
  const t = esc(table);
  const role = new RegExp(`ALTER TABLE ${t} OWNER TO (\\w+_owner);`).exec(sql)?.[1] ?? '\\w+_owner';
  const checks: Record<string, RegExp> = {
    enable: new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`),
    force: new RegExp(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`),
    owner: new RegExp(`ALTER TABLE ${t} OWNER TO \\w+_owner;`),
    revoke: new RegExp(`REVOKE ALL ON ${t} FROM PUBLIC;`),
    policy: new RegExp(
      `CREATE POLICY \\w+ ON ${t}\\s+FOR ALL TO ${role}\\s+` +
        `USING \\(current_user = '${role}'\\)\\s+WITH CHECK \\(current_user = '${role}'\\);`,
    ),
  };
  return Object.keys(checks).filter((name) => !checks[name]?.test(sql));
};

/** Each mutation breaks one owner-only requirement in the SQL; `fails` is the check it must trip. */
const ownerOnlyMutations = (t: string): [fails: string, from: RegExp, to: string][] => {
  const policy = `(ON ${t}\\s+FOR ALL)( TO \\w+_owner)?(\\s+USING )(\\(current_user = '\\w+'\\))(\\s+WITH CHECK )`;
  return [
    ['enable', new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`), ''],
    ['force', new RegExp(`ALTER TABLE ${t} FORCE ROW LEVEL SECURITY;`), ''],
    ['owner', new RegExp(`ALTER TABLE ${t} OWNER TO \\w+_owner;`), ''],
    ['revoke', new RegExp(`REVOKE ALL ON ${t} FROM PUBLIC;`), ''],
    ['policy', new RegExp(`(ON ${t}\\s+FOR ALL) TO \\w+_owner`), '$1'],
    ['policy', new RegExp(`${policy}`), '$1$2$3(true)$5'],
    ['policy', new RegExp(`${policy}\\(current_user = '\\w+'\\)`), '$1$2$3$4$5(true)'],
  ];
};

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

  it.each(OWNER_ONLY_TABLES)(
    '%s is owner-only: RLS, owner, no PUBLIC grant, owner policy',
    (table) => {
      expect(ownerOnlyFailures(all, table)).toEqual([]);
    },
  );

  it.each(
    OWNER_ONLY_TABLES.flatMap((t) => ownerOnlyMutations(esc(t)).map((m) => [t, ...m] as const)),
  )('%s owner-only check fails when %s requirement is broken (%#)', (table, fails, from, to) => {
    const mutated = all.replace(from, to);
    expect(mutated).not.toBe(all);
    expect(ownerOnlyFailures(mutated, table)).toContain(fails);
  });

  it('makes the event log append-only', () => {
    expect(all).toContain('BEFORE UPDATE OR DELETE ON event_log.event');
    expect(all).toContain('REVOKE UPDATE, DELETE, TRUNCATE ON event_log.event FROM PUBLIC');
  });

  it('sets no custom parameter in a function SET clause', () => {
    // A function-level `SET some.name = ...` needs superuser or GRANT SET ON PARAMETER at CREATE
    // time; the migrator is a plain role, so 0285 failed with "permission denied to set
    // parameter". Use set_config(name, value, true) in the body instead.
    expect(all).not.toMatch(/^\s*SET [a-z_]+\.[a-z_]+\s*(=|TO)/m);
  });

  it('has no passwords or login roles', () => {
    expect(all).not.toMatch(/PASSWORD/i);
    expect(all.replace(/NOLOGIN/g, '')).not.toMatch(/\bLOGIN\b/i);
  });

  it('defines interaction_turn and all schemas', () => {
    expect(tables).toContain('history.interaction_turn');
    const schemas = ['registry', 'tools', 'policy', 'runtime', 'scheduling'];
    for (const s of [...schemas, 'event_log', 'history', 'memory']) {
      expect(all).toContain(`CREATE SCHEMA IF NOT EXISTS ${s};`);
    }
  });
});
