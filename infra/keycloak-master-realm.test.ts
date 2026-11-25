import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OURS,
  fakeKcadm,
  realmJson,
  runUpgrade,
  scratch,
  upgradeScript,
} from './keycloak-upgrade-harness';

describe('apply-realm-security.sh also hardens the master realm (#933)', () => {
  const updated = (calls: string[]) =>
    calls.filter((c) => c.startsWith('update ')).map((c) => c.split(' ')[1]);
  const gets = (calls: string[]) =>
    calls.filter((c) => c.startsWith('get ')).map((c) => c.split(' ')[1]);

  it('updates the magnet realm and the master realm with the same values', () => {
    const r = runUpgrade('master-both', { bruteForceProtected: false });
    expect(r.status).toBe(0);
    expect(updated(r.calls)).toEqual(['realms/magnet', 'realms/master']);
    const up = r.calls.filter((c) => c.startsWith('update '));
    for (const c of up) {
      expect(c).toContain('-s bruteForceProtected=true');
      expect(c).toContain('-s permanentLockout=false');
      expect(c).toContain('-s passwordPolicy=length(12) and notUsername and notEmail');
    }
    expect(r.stdout).toContain('applied to realm "master"');
  });

  it('reads every realm before it changes any', () => {
    const r = runUpgrade('master-order', { bruteForceProtected: false });
    const verbs = r.calls.map((c) => c.split(' ')[0]);
    const firstUpdate = verbs.indexOf('update');
    expect(verbs.slice(0, firstUpdate).filter((v) => v === 'get').length).toBe(2);
    expect(gets(r.calls).slice(0, 2)).toEqual(['realms/magnet', 'realms/master']);
  });

  it('changes nothing when only the master realm is stricter (exit 3)', () => {
    const r = runUpgrade(
      'master-stricter',
      { bruteForceProtected: false },
      { env: { FAKE_REALM_MASTER: realmJson({ ...OURS, failureFactor: 3 }) } },
    );
    expect(r.status).toBe(3);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('realm master, failureFactor');
  });

  it('changes nothing when the master realm cannot be read (exit 4)', () => {
    const r = runUpgrade(
      'master-unreadable',
      { bruteForceProtected: false },
      { env: { FAKE_REALM_MASTER: 'HTTP 403 Forbidden' } },
    );
    expect(r.status).toBe(4);
    expect(r.updated).toBe(false);
    expect(r.stderr).toContain('realm "master"');
  });

  it('--force applies to both realms and names the master realm in the warning', () => {
    const r = runUpgrade(
      'master-force',
      { bruteForceProtected: false },
      { args: ['--force'], env: { FAKE_REALM_MASTER: realmJson({ ...OURS, failureFactor: 3 }) } },
    );
    expect(r.status).toBe(0);
    expect(updated(r.calls)).toEqual(['realms/magnet', 'realms/master']);
    expect(r.stderr).toContain('WARNING: weakening');
    expect(r.stderr).toContain('realm master');
  });

  it('KC_REALM changes the application realm but master is still hardened', () => {
    const r = runUpgrade('master-kc-realm', OURS, { env: { KC_REALM: 'acme' } });
    expect(updated(r.calls)).toEqual(['realms/acme', 'realms/master']);
  });

  it('KC_REALM=master does not harden it twice', () => {
    const r = runUpgrade('master-dup', OURS, { env: { KC_REALM: 'master' } });
    expect(updated(r.calls)).toEqual(['realms/master']);
  });

  it('KC_REALMS replaces the default list', () => {
    const r = runUpgrade('master-realms', OURS, { env: { KC_REALMS: 'magnet' } });
    expect(updated(r.calls)).toEqual(['realms/magnet']);
  });

  it.each([' ', '\t', '\n'])('refuses a blank KC_REALMS %j (exit 2, nothing touched)', (v) => {
    const r = runUpgrade(`master-blank-`, OURS, { env: { KC_REALMS: v } });
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it('does not glob-expand KC_REALMS against the working directory', () => {
    const dir = join(scratch, 'globdir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'evil'), '');
    writeFileSync(join(dir, 'bin'), '');
    const log = join(scratch, 'master-glob.log');
    writeFileSync(log, '');
    const res = spawnSync('sh', [upgradeScript], {
      encoding: 'utf8',
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        KCADM: fakeKcadm,
        KC_ADMIN_USER: 'admin',
        KC_ADMIN_PASSWORD: 's3cret',
        FAKE_LOG: log,
        FAKE_REALM: realmJson(OURS),
        KC_REALMS: '*',
      },
    });
    expect(res.status).toBe(2);
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('fails (non-zero) when the master update fails after the magnet update', () => {
    const r = runUpgrade(
      'master-update-fails',
      { bruteForceProtected: false },
      {
        env: { FAKE_FAIL_UPDATE: 'realms/master' },
      },
    );
    expect(r.status).not.toBe(0);
    expect(updated(r.calls)).toEqual(['realms/magnet', 'realms/master']);
  });

  it.each(['../x', 'a/b', 'a b/..', '..', 'x?y', 'a;b'])(
    'rejects the realm name %j before touching Keycloak',
    (name) => {
      const r = runUpgrade(`master-bad-${name.replace(/\W+/g, '_')}`, OURS, {
        env: { KC_REALMS: name },
      });
      expect(r.status).toBe(2);
      expect(r.calls).toEqual([]);
    },
  );
});
