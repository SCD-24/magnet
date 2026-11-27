import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * #977 slice E (migration 0246): platform-api saves the license key as the NOLOGIN role
 * platform_api_license. The Helm path gets the login from db-bootstrap, so the order and the names
 * below have to hold, and the chart README has to tell operators who bring their own login.
 */
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('platform_api_license reaches the platform-api login (#977)', () => {
  const migration = read('../db/migrations/0246_instance_license_key.sql');
  const bootstrap = read('postgres/init/01-databases.sh');

  it('0246 grants the role to the login that db-bootstrap creates', () => {
    expect(bootstrap).toContain("'magnet_platform_api'");
    // INHERIT FALSE: the login reaches the key only through SET LOCAL ROLE, never by inheritance (#946 item 5).
    expect(migration).toMatch(
      /GRANT platform_api_license TO magnet_platform_api WITH INHERIT FALSE, SET TRUE/,
    );
    expect(migration).not.toMatch(/GRANT platform_api_license TO magnet_platform_api;/);
  });

  it('db-bootstrap runs before migrate in the chart, so the login exists when 0246 runs', () => {
    const weight = (file: string): number => {
      const m = /"weight" (-?\d+)/.exec(read(`../deploy/helm/magnet/templates/hooks/${file}`));
      return Number(m?.[1]);
    };
    expect(weight('db-bootstrap-job.yaml')).toBeLessThan(weight('migrate-job.yaml'));
  });

  it('the chart README says how to grant the role to a login of another name', () => {
    const readme = read('../deploy/helm/magnet/README.md');
    expect(readme).toContain(
      'GRANT platform_api_license TO <platform-api login> WITH INHERIT FALSE, SET TRUE;',
    );
    expect(readme).toContain("pg_has_role('<platform-api login>', 'platform_api_license', 'SET')");
  });
});
