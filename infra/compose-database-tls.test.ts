import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../scripts/dev-all-env.mjs';

/**
 * PQC-5c: the Compose Postgres serves TLS and every Magnet client verifies it. These tests pin the
 * lock-out safeguards: each risky setting has an `.env` switch, and production.env cannot override it.
 */
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Service {
  command?: string[];
  entrypoint?: string[];
  environment?: Record<string, unknown>;
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
}
const services = (parse(read('../docker-compose.yml')) as { services: Record<string, Service> })
  .services;
const generated = (
  parse(read('../deploy/compose/services.generated.yml')) as {
    services: Record<string, Service>;
  }
).services;

const SSLMODE = 'sslmode=${MAGNET_DB_SSLMODE:-verify-full}';
const SWITCHES = [
  'MAGNET_PG_SSL',
  'MAGNET_PG_SSL_GROUPS',
  'MAGNET_DB_SSLMODE',
  'MAGNET_PG_HBA_FILE',
] as const;

const databaseUrls = (): [string, string][] =>
  [
    ...Object.entries(generated).map(
      ([name, svc]) => [name, svc.environment?.DATABASE_URL] as const,
    ),
    ['seed-agent', services['seed-agent']?.environment?.DATABASE_URL] as const,
  ].flatMap(([name, url]) => (typeof url === 'string' ? [[name, url] as [string, string]] : []));

describe('Compose database TLS (PQC-5c)', () => {
  it('gives every Compose DATABASE_URL (services, migrate, seed-agent) verify-full and a CA file', () => {
    const urls = databaseUrls();
    expect(urls.map(([name]) => name)).toEqual(
      expect.arrayContaining(['migrate', 'seed-agent', 'platform-api', 'policy-guard']),
    );
    expect(urls.length).toBeGreaterThanOrEqual(12);
    for (const [name, url] of urls) {
      expect(url, name).toContain(SSLMODE);
      expect(url, name).toContain('sslrootcert=/var/run/magnet/tls/bundle.pem');
      expect(url, name).toContain('@postgres:5432/'); // verify-full checks the host name `postgres`
    }
  });

  it('mounts a file at the CA path in every service that has a DATABASE_URL', () => {
    const all = { ...generated, 'seed-agent': services['seed-agent'] as Service };
    for (const [name, url] of databaseUrls()) {
      // The directory mount (services) or the single-file mount (migrate) that holds bundle.pem.
      const mounted = (all[name]?.volumes ?? []).some((v) =>
        /:\/var\/run\/magnet\/tls(\/bundle\.pem)?:ro$/.test(v),
      );
      expect(mounted, `${name} (${url.split('?')[0]?.replace(/\/\/[^@]*@/, '//***@')})`).toBe(true);
    }
  });

  it('makes the Postgres server prefer the hybrid group behind a `?` guard and switch off with one variable', () => {
    const command = (services.postgres?.command ?? []).join(' ');
    expect(command).toContain('ssl=${MAGNET_PG_SSL:-on}');
    expect(command).toContain('ssl_groups=${MAGNET_PG_SSL_GROUPS:-?X25519MLKEM768:');
    expect(command).toContain(
      'ssl_groups=${MAGNET_PG_SSL_GROUPS:-?X25519MLKEM768:X25519:prime256v1}',
    );
    expect(command).toContain('ssl_cert_file=/var/run/magnet/pg-tls/tls.crt');
    expect(command).toContain('ssl_key_file=/var/run/magnet/pg-tls/tls.key');
    expect(command).toContain('ssl_min_protocol_version=TLSv1.2');
    expect(command).toContain('max_connections=200');
  });

  it('copies the key into the container with the postgres owner and mode 0600 before the image entrypoint', () => {
    const [shell, flag, script, arg0] = services.postgres?.entrypoint ?? [];
    expect([shell, flag, arg0]).toEqual(['/bin/sh', '-c', '--']);
    expect(script).toContain(
      'install -o postgres -g postgres -m 0600 /var/run/magnet/pg-tls-src/tls.key',
    );
    expect(script).toContain('exec docker-entrypoint.sh "$$@"');
    expect(services.postgres?.volumes).toContain(
      '${MAGNET_TLS_DIR:-./infra/tls/dev}/postgres:/var/run/magnet/pg-tls-src:ro',
    );
  });

  it('waits for tls-init, which does not itself depend on postgres', () => {
    expect(services.postgres?.depends_on?.['tls-init']?.condition).toBe(
      'service_completed_successfully',
    );
    expect(generated['tls-init']).not.toHaveProperty('depends_on');
    expect(generated.migrate?.depends_on?.['tls-init']?.condition).toBe(
      'service_completed_successfully',
    );
  });

  it('makes db-bootstrap verify the server with the dev CA, with the same switch', () => {
    const env = services['db-bootstrap']?.environment ?? {};
    expect(env.PGSSLMODE).toBe('${MAGNET_DB_SSLMODE:-verify-full}');
    expect(env.PGSSLROOTCERT).toBe('/var/run/magnet/pg-tls-src/ca.crt');
    expect(services['db-bootstrap']?.volumes).toContain(
      '${MAGNET_TLS_DIR:-./infra/tls/dev}/postgres:/var/run/magnet/pg-tls-src:ro',
    );
  });

  it('leaves the Temporal and Keycloak database settings alone', () => {
    const text = read('../docker-compose.yml');
    expect(text).toContain('KC_DB_URL: jdbc:postgresql://postgres:5432/keycloak\n');
    expect(text).toContain('SQL_HOST: postgres\n');
    expect(text).not.toMatch(/SQL_TLS|KC_DB_URL_PROPERTIES|SQL_.*SSL/);
  });

  it('keeps production.env from setting any database TLS switch (it loads after .env and would block the revert)', () => {
    const set = parseEnv(read('../deploy/compose/production.env'));
    for (const name of SWITCHES) expect(set, name).not.toHaveProperty(name);
    const uncommented = read('../deploy/compose/production.env')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    for (const name of SWITCHES) expect(uncommented, name).not.toContain(name);
  });

  it('starts every printf append to .env with a newline, so a .env without a trailing newline is not corrupted', () => {
    for (const file of ['../.env.example', '../docs/self-hosting.md']) {
      const appends = read(file)
        .split('\n')
        .filter(
          (line) =>
            line.includes('printf') &&
            /MAGNET_PG_(SSL|HBA_FILE)=/.test(line) &&
            line.includes('>> .env'),
        );
      expect(appends.length, file).toBeGreaterThan(0);
      for (const line of appends) expect(line, file).toContain("printf '\\nMAGNET_");
    }
  });

  it('documents the switches in .env.example, commented out, with their defaults', () => {
    const text = read('../.env.example');
    expect(text).toMatch(/^# MAGNET_PG_SSL=on$/m);
    expect(text).toMatch(/^# MAGNET_DB_SSLMODE=verify-full$/m);
    expect(text).toMatch(/^# MAGNET_PG_SSL_GROUPS=\?X25519MLKEM768:X25519:prime256v1$/m);
    const uncommented = text.split('\n').filter((line) => !line.trim().startsWith('#'));
    for (const name of SWITCHES) {
      expect(
        uncommented.some((line) => line.startsWith(`${name}=`)),
        name,
      ).toBe(false);
    }
  });
});
