import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Svc = {
  image?: string;
  entrypoint?: string[];
  restart?: string;
  environment?: Record<string, string>;
  depends_on?: Record<string, { condition?: string }>;
};
import { realmJson, runUpgrade } from './keycloak-upgrade-harness';

// --check-signup-only (#1020, S5): a read-only gate on the LIVE realms, used by the proxy overlay's
// `signup-guard`. The fake kcadm answers `get realms/<name>` with FAKE_REALM (and FAKE_REALM_MASTER for master).
const check = (
  name: string,
  magnet: Record<string, string | number | boolean>,
  args: string[] = ['--check-signup-only'],
) => runUpgrade(name, magnet, { args });
const root = join(__dirname, '..');

describe('apply-realm-security.sh --check-signup-only', () => {
  it('exits 0 and changes nothing when sign-up is closed in both realms', () => {
    const r = check('su-closed', { registrationAllowed: false });
    expect(r.status).toBe(0);
    expect(r.updated).toBe(false);
    expect(r.stdout).toContain('sign-up is closed');
    expect(r.calls.filter((c) => c.startsWith('get ')).map((c) => c.split(' ')[1])).toEqual([
      'realms/magnet',
      'realms/master',
    ]);
  });

  it('exits 5 when the magnet realm has sign-up open (an older restored database)', () => {
    const r = runUpgrade(
      'su-open',
      { registrationAllowed: true },
      {
        args: ['--check-signup-only'],
        env: { FAKE_REALM_MASTER: realmJson({ registrationAllowed: false }) },
      },
    );
    expect(r.status).toBe(5);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('sign-up is open in realm(s) "magnet" (');
    expect(r.stderr).toContain('imports the realm file only once');
  });

  it('exits 5 when only the master realm has sign-up open', () => {
    const r = runUpgrade(
      'su-master',
      { registrationAllowed: false },
      {
        args: ['--check-signup-only'],
        env: { FAKE_REALM_MASTER: realmJson({ registrationAllowed: true }) },
      },
    );
    expect(r.status).toBe(5);
    expect(r.stderr).toContain('"master"');
  });

  it('fails closed with exit 4 when the value cannot be read', () => {
    for (const [i, answer] of [
      '',
      'HTTP 403 Forbidden',
      '{ "registrationAllowed" : "maybe" }',
    ].entries()) {
      const r = runUpgrade(
        `su-unread-${i}`,
        { registrationAllowed: false },
        { args: ['--check-signup-only'], env: { FAKE_REALM: answer } },
      );
      expect(r.status, answer).toBe(4);
      expect(r.updated).toBe(false);
    }
  });

  it('asks only for registrationAllowed, never updates, and never reads the lockout values', () => {
    const r = check('su-fields', { registrationAllowed: true });
    for (const c of r.calls.filter((c) => c.startsWith('get realms/')))
      expect(c).toContain('--fields registrationAllowed');
    expect(r.calls.some((c) => c.startsWith('update '))).toBe(false);
  });

  it('is a separate mode: the normal run still exits 0 or 3, never 5', () => {
    const r = runUpgrade('su-normal', { bruteForceProtected: false, registrationAllowed: true });
    expect(r.status).toBe(0);
  });

  it('rejects an unknown flag with the new usage', () => {
    const r = check('su-usage', { registrationAllowed: false }, ['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--check-signup-only');
  });
});

describe('proxy overlay wires signup-guard (static)', () => {
  const overlay = parse(readFileSync(join(root, 'deploy/compose/proxy.yml'), 'utf8')) as {
    services: Record<string, Svc>;
  };

  it('the proxy waits for signup-guard to complete', () => {
    expect(overlay.services.proxy.depends_on?.['signup-guard']?.condition).toBe(
      'service_completed_successfully',
    );
  });

  it('signup-guard runs the retry wrapper with --check-signup-only, as a one-shot, over https with the CA', () => {
    const g = overlay.services['signup-guard'] as Svc;
    expect(g.entrypoint).toEqual([
      '/bin/sh',
      '/upgrade/apply-realm-security-retry.sh',
      '--check-signup-only',
    ]);
    expect(g.restart).toBe('no');
    expect(g.environment?.KC_URL).toBe('https://keycloak:8443');
    expect(g.environment?.KC_CA_FILE).toBe('/keycloak-ca/ca.crt');
    expect(g.environment?.KC_BOOTSTRAP_ADMIN_PASSWORD).toBe(
      '${KEYCLOAK_ADMIN_PASSWORD:?set in .env}',
    );
    expect(Object.keys(g.depends_on ?? {}).sort()).toEqual(['keycloak', 'tls-init']);
  });

  it('uses the same Keycloak image as keycloak-realm-security in the base file', () => {
    const base = parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8')) as {
      services: Record<string, Svc>;
    };
    expect(overlay.services['signup-guard']?.image).toBe(
      base.services['keycloak-realm-security']?.image,
    );
  });

  it('keycloak does not wait for signup-guard (it would deadlock: the guard needs Keycloak)', () => {
    expect(Object.keys(overlay.services.keycloak?.depends_on ?? {})).not.toContain('signup-guard');
  });
});
