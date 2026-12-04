import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { parseEnv } from '../scripts/dev-all-env.mjs';

/**
 * PQC-5d: the opt-in pg_hba.conf for the Compose Postgres. No socket is opened: the file is parsed as text.
 * A wrong rule order or path locks every client out, so the shape is pinned here.
 */
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Rule {
  type: string;
  database: string;
  user: string;
  address: string | undefined;
  method: string;
}

/** Rules of a pg_hba.conf: comments and blank lines dropped, `local` lines have no address. */
const rules = (text: string): Rule[] =>
  text
    .split('\n')
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [type = '', database = '', user = '', ...rest] = line.split(/\s+/);
      const method = rest.at(-1) ?? '';
      return { type, database, user, address: type === 'local' ? undefined : rest[0], method };
    });

const hba = rules(read('./postgres/pg_hba.conf'));
const IMAGE_DEFAULT_HBA = '/var/lib/postgresql/18/docker/pg_hba.conf';
const LOOPBACK = ['127.0.0.1/32', '::1/128'];
const EXEMPT_ROLES = ['temporal', 'keycloak'];

const tcpRules = hba.filter((rule) => rule.type !== 'local');
const compose = (
  parse(read('../docker-compose.yml')) as {
    services: Record<string, { command?: string[]; volumes?: string[] }>;
  }
).services;

/** Roles `infra/postgres/init/01-databases.sh` creates with LOGIN. */
const bootstrapRoles = (): string[] =>
  [
    ...read('./postgres/init/01-databases.sh').matchAll(
      /CREATE ROLE %I LOGIN[^']*',\s*'([a-z_]+)'/g,
    ),
  ].map((m) => m[1] as string);

describe('Compose pg_hba.conf (PQC-5d)', () => {
  it('ends with a plaintext reject for everyone', () => {
    expect(hba.at(-1)).toMatchObject({
      type: 'host',
      database: 'all',
      user: 'all',
      address: 'all',
      method: 'reject',
    });
  });

  it('allows plaintext TCP only to temporal, keycloak and loopback addresses', () => {
    const plaintext = tcpRules.filter((rule) => rule.type === 'host' && rule.method !== 'reject');
    expect(plaintext.length).toBeGreaterThan(0);
    for (const rule of plaintext) {
      const ok = EXEMPT_ROLES.includes(rule.user) || LOOPBACK.includes(rule.address ?? '');
      expect(ok, JSON.stringify(rule)).toBe(true);
    }
  });

  it('keeps the Unix socket rule the image entrypoint needs on an empty volume', () => {
    expect(hba[0]).toMatchObject({ type: 'local', database: 'all', user: 'all' });
  });

  it('requires TLS and a password for every other role with one hostssl catch-all before the reject', () => {
    const catchAll = tcpRules.findIndex((rule) => rule.type === 'hostssl');
    expect(tcpRules[catchAll]).toMatchObject({
      database: 'all',
      user: 'all',
      address: 'all',
      method: 'scram-sha-256',
    });
    expect(tcpRules.filter((rule) => rule.type === 'hostssl')).toHaveLength(1);
    expect(catchAll).toBe(tcpRules.length - 2);
  });

  it('puts the temporal and keycloak rules before the hostssl catch-all, and names no other role', () => {
    const named = hba.filter((rule) => rule.type === 'host' && !['all'].includes(rule.user));
    expect(named.map((rule) => rule.user).sort()).toEqual([...EXEMPT_ROLES].sort());
    const firstSsl = hba.findIndex((rule) => rule.type === 'hostssl');
    for (const rule of named) expect(hba.indexOf(rule)).toBeLessThan(firstSsl);
  });

  it('covers every role the bootstrap script creates, other than temporal and keycloak, with the hostssl rule', () => {
    const roles = bootstrapRoles();
    expect(roles).toEqual(expect.arrayContaining(['magnet', 'magnet_policy_guard', 'temporal']));
    const exempt = hba.filter((rule) => rule.type === 'host' && EXEMPT_ROLES.includes(rule.user));
    const sslUser = hba.find((rule) => rule.type === 'hostssl')?.user;
    for (const role of roles.filter((name) => !EXEMPT_ROLES.includes(name))) {
      const plaintext = exempt.some((rule) => rule.user === role);
      expect(plaintext, role).toBe(false);
      expect(sslUser === 'all' || sslUser === role, role).toBe(true);
    }
  });

  it('lists no role by name outside the temporal and keycloak lines', () => {
    const text = read('./postgres/pg_hba.conf')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(text).not.toMatch(/magnet/);
  });
});

describe('Compose wiring of the pg_hba.conf (PQC-5d)', () => {
  it('defaults hba_file to the image own file, so nothing changes until the owner opts in', () => {
    const command = compose.postgres?.command ?? [];
    expect(command).toContain(`hba_file=\${MAGNET_PG_HBA_FILE:-${IMAGE_DEFAULT_HBA}}`);
    expect(command.at(-1)).toContain('hba_file=');
  });

  it('mounts the repository file read-only at the path the opt-in value names', () => {
    expect(compose.postgres?.volumes).toContain(
      './infra/postgres/pg_hba.conf:/etc/magnet/pg_hba.conf:ro',
    );
  });

  it('does not set MAGNET_PG_HBA_FILE in production.env (it loads after .env and would block the revert)', () => {
    const env = read('../deploy/compose/production.env');
    expect(parseEnv(env)).not.toHaveProperty('MAGNET_PG_HBA_FILE');
    const code = env.split('\n').filter((line) => !line.trim().startsWith('#'));
    expect(code.join('\n')).not.toContain('MAGNET_PG_HBA_FILE');
  });

  it('documents the opt-in in .env.example commented out, never set', () => {
    const text = read('../.env.example');
    expect(text).toMatch(/^# MAGNET_PG_HBA_FILE=\/etc\/magnet\/pg_hba\.conf$/m);
    expect(text.split('\n').some((line) => line.startsWith('MAGNET_PG_HBA_FILE='))).toBe(false);
  });
});
