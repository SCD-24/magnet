import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const SCRIPT_PATH = 'infra/policy-upgrade/check-null-grant-actions.sql';
const script = read('./policy-upgrade/check-null-grant-actions.sql');
const squash = (s: string) => s.replace(/\s+/g, ' ');

describe('pre-deploy NULL grant actions check (#837)', () => {
  it('selects the non-deny grants without an action list, grouped by tool', () => {
    const sql = squash(script);
    expect(sql).toContain(
      'SELECT tool_id, pg_catalog.count(*) AS grants FROM policy."grant" WHERE actions IS NULL AND mode OPERATOR(pg_catalog.<>) \'deny\' GROUP BY 1',
    );
  });

  it('fails instead of passing when a row exists or when RLS would hide the rows', () => {
    expect(script).toMatch(/^\\set ON_ERROR_STOP 1$/m);
    expect(script).toContain('rolsuper OR rolbypassrls FROM pg_catalog.pg_roles');
    expect(script).toMatch(/IF NOT coalesce\(/);
  });

  it('pins search_path so database-owned objects cannot shadow names (CVE-2018-1058)', () => {
    expect(script).toMatch(/^SET search_path = pg_catalog, pg_temp;$/m);
    expect(script.indexOf('SET search_path')).toBeLessThan(script.indexOf('DO $check$'));
    expect(script).toMatch(/^BEGIN READ ONLY;$/m);
    expect(script).toContain("mode OPERATOR(pg_catalog.<>) 'deny'");
    expect(script.match(/RAISE EXCEPTION/g)).toHaveLength(2);
  });

  it('only reads', () => {
    const code = script
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('--'))
      .join('\n')
      .replace(/'[^']*'/g, "''")
      .replace(/"[^"]*"/g, '""');
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE|GRANT)\b/i);
  });

  it('is documented where operators upgrade', () => {
    expect(read('../README.md')).toContain(SCRIPT_PATH);
    const guard = read('../services/policy-guard/README.md');
    expect(guard).toContain(SCRIPT_PATH);
    expect(guard).toContain('event: "policy.grant_actions_null"');
  });

  it('names the alert event the Guard logs', () => {
    const rust = read('../services/policy-guard/src/api/legacy_grant.rs');
    expect(rust).toContain('pub const ALERT_EVENT: &str = "policy.grant_actions_null";');
    expect(rust).toContain(SCRIPT_PATH);
  });
});
