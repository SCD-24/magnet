import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeVault } from './helm-issue-tokens-harness.js';

/**
 * #819 (ADR 0002), Helm: infra/vault/helm-issue-tokens.sh issues the three per-service tokens and revokes
 * the ones they replace (including an old shared token). A stand-in `vault` CLI keeps its state in files, so
 * the real script runs end to end without a Vault server. Nothing here talks to a real Vault.
 */
const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const SCRIPT = path('./vault/helm-issue-tokens.sh');
const POLICY_DIR = path('./vault/policies');
const SERVICES = ['model-gateway', 'oauth-broker', 'egress-proxy'] as const;
const OPERATOR = 'op-token';
const OLD_SHARED = 'old-shared-token';

let work: string;
let state: string;
let env: Record<string, string>;

const run = (mode: string, extra: Record<string, string> = {}) =>
  spawnSync('sh', [SCRIPT, mode], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20_000 });
const calls = (): string[] => {
  const file = join(state, 'calls.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};
const lines = (file: string): string[] =>
  existsSync(join(state, file))
    ? readFileSync(join(state, file), 'utf8').split('\n').filter(Boolean)
    : [];
const stored = (svc: string, version?: number): string =>
  readFileSync(
    join(
      state,
      'kv',
      `magnet/${svc}/vault`,
      String(version ?? lines(`kv/magnet/${svc}/vault/current`)[0]),
    ),
    'utf8',
  ).trim();
/** Seed an entry the way an operator did before this script: a stored token that is valid in Vault. */
const seed = (svc: string, token: string): void => {
  const dir = join(state, 'kv', `magnet/${svc}/vault`);
  mkdirSync(dir, { recursive: true });
  const n = existsSync(join(dir, 'current'))
    ? Number(readFileSync(join(dir, 'current'), 'utf8')) + 1
    : 1;
  writeFileSync(join(dir, String(n)), `${token}\n`);
  writeFileSync(join(dir, 'current'), `${n}\n`);
  writeFileSync(join(state, 'tokens'), `${lines('tokens').concat(token).join('\n')}\n`);
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'helm-issue-'));
  state = join(work, 'state');
  mkdirSync(state);
  mkdirSync(join(work, 'bin'));
  writeFileSync(join(work, 'bin', 'vault'), fakeVault(OPERATOR));
  chmodSync(join(work, 'bin', 'vault'), 0o755);
  env = {
    PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
    FAKE_VAULT_DIR: state,
    VAULT_ADDR: 'http://127.0.0.1:1',
    VAULT_TOKEN: OPERATOR,
  };
  writeFileSync(join(state, 'tokens'), `${OPERATOR}\n`);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('infra/vault/helm-issue-tokens.sh issue', () => {
  it('writes the three policies and one orphan token per service with only its own policy', () => {
    const res = run('issue');
    expect(res.status, res.stderr).toBe(0);
    const policyWrites = calls().filter((c) => c.startsWith('policy write'));
    expect(policyWrites.map((c) => c.split(' ')[2])).toEqual(SERVICES.map((s) => `magnet-${s}`));
    const creates = calls().filter((c) => c.startsWith('token create'));
    expect(creates).toHaveLength(3);
    SERVICES.forEach((svc, i) => {
      expect(creates[i]).toContain(`-policy=magnet-${svc}`);
      expect(creates[i]).toContain('-orphan');
      expect(creates[i]).toContain('-ttl=2160h');
      expect(creates[i]).not.toMatch(/-policy=(root|default|magnet-read)/);
      expect(readFileSync(join(state, `policy.magnet-${svc}`), 'utf8')).toBe(
        readFileSync(join(POLICY_DIR, `${svc}.hcl`), 'utf8'),
      );
      expect(stored(svc)).toMatch(new RegExp(`^tok-\\d-magnet-${svc}$`));
    });
    expect(new Set(SERVICES.map((s) => stored(s))).size).toBe(3);
  });

  it('never puts a token value in the output or on a command line', () => {
    seed('model-gateway', OLD_SHARED);
    const res = run('issue');
    expect(res.status, res.stderr).toBe(0);
    const all = `${res.stdout}${res.stderr}${calls().join('\n')}`;
    for (const svc of SERVICES) expect(all).not.toContain(stored(svc));
    expect(all).not.toContain(OLD_SHARED);
    expect(calls().filter((c) => c.startsWith('kv put'))).toHaveLength(3);
    for (const c of calls().filter((c) => c.startsWith('kv put'))) expect(c).toContain('token=-');
  });

  it('revokes nothing, so running pods keep their old token', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
    expect(lines('tokens')).toContain(OLD_SHARED);
  });

  it('honours VAULT_KV_MOUNT and VAULT_SERVICES_TOKEN_TTL', () => {
    const res = run('issue', { VAULT_KV_MOUNT: 'kv', VAULT_SERVICES_TOKEN_TTL: '30d' });
    expect(res.status, res.stderr).toBe(0);
    for (const c of calls().filter((c) => c.startsWith('kv put'))) expect(c).toContain('-mount=kv');
    for (const c of calls().filter((c) => c.startsWith('token create')))
      expect(c).toContain('-ttl=30d');
  });

  it('revokes a token again when it could not be stored, and stops', () => {
    writeFileSync(join(state, 'kv-put-fails'), '');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not store');
    expect(res.stderr).toContain('it was revoked again');
    expect(lines('tokens')).toEqual([OPERATOR]);
    expect(lines('revoked.log')).toHaveLength(1);
    expect(calls().filter((c) => c.startsWith('token create'))).toHaveLength(1);
  });

  it('says the token is still valid when it could neither be stored nor revoked', () => {
    writeFileSync(join(state, 'kv-put-fails'), '');
    writeFileSync(join(state, 'revoke-fails'), '');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not store');
    expect(res.stderr).toContain('still valid');
    expect(res.stderr).not.toContain('it was revoked again');
    // The accessor is printed, so the operator can paste the revoke command (the token value never is).
    expect(res.stderr).toContain('vault token revoke -accessor acc-1');
    // The Vault CLI rejects -mode=orphan together with -accessor, so the message must not offer it.
    expect(res.stderr).not.toContain('-mode=orphan');
    expect(lines('tokens')).toHaveLength(2);
    expect(`${res.stdout}${res.stderr}`).not.toContain(lines('tokens')[1]);
  });

  it.each(['24', 'h', '1w', '-1h', '24h;rm', '2 h'])(
    'refuses VAULT_SERVICES_TOKEN_TTL=%j before any Vault call',
    (ttl) => {
      const res = run('issue', { VAULT_SERVICES_TOKEN_TTL: ttl });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('VAULT_SERVICES_TOKEN_TTL');
      expect(calls()).toEqual([]);
    },
  );

  it('refuses a missing policy file before any Vault call', () => {
    const res = run('issue', { VAULT_POLICY_DIR: join(work, 'nowhere') });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('is missing');
    expect(calls()).toEqual([]);
  });

  it('refuses VAULT_OLD_SHARED_TOKEN on issue, which would otherwise be silently ignored', () => {
    const res = run('issue', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status).toBe(1);
    expect(calls()).toEqual([]);
  });

  it('refuses an unknown mode and a missing VAULT_TOKEN', () => {
    expect(run('revoke').status).toBe(2);
    expect(run('').status).toBe(2);
    const res = run('issue', { VAULT_TOKEN: '' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('VAULT_TOKEN');
    expect(calls()).toEqual([]);
  });
});

describe('infra/vault/helm-issue-tokens.sh revoke-previous', () => {
  it('revokes the old shared token held in all three entries, once, and keeps the new ones', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    const fresh = SERVICES.map((s) => stored(s));
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 1 previous token(s)');
    expect(lines('revoked.log')).toEqual([OLD_SHARED]);
    expect(lines('tokens')).toEqual([OPERATOR, ...fresh]);
  });

  it('revokes a shared token that was never stored, given as VAULT_OLD_SHARED_TOKEN', () => {
    writeFileSync(join(state, 'tokens'), `${OPERATOR}\n${OLD_SHARED}\n`);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status, res.stderr).toBe(0);
    expect(lines('tokens')).not.toContain(OLD_SHARED);
    expect(lines('tokens')).toHaveLength(4);
  });

  it('revokes the tokens of every older version after two issues in a row', () => {
    expect(run('issue').status).toBe(0);
    const first = SERVICES.map((s) => stored(s, 1));
    expect(run('issue').status).toBe(0);
    const second = SERVICES.map((s) => stored(s));
    expect(run('revoke-previous').status).toBe(0);
    const left = lines('tokens');
    for (const t of first) expect(left).not.toContain(t);
    for (const t of second) expect(left).toContain(t);
    expect(left).toContain(OPERATOR);
  });

  it('revokes only the old token, never its children (revoke-orphan, not the default tree revoke)', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    // A token made from the old shared one, for example the operator's own or another application's.
    writeFileSync(join(state, 'tokens'), `${lines('tokens').concat('child-of-old').join('\n')}\n`);
    writeFileSync(join(state, `children.${OLD_SHARED}`), 'child-of-old\n');
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(lines('revoked.log')).toEqual([OLD_SHARED]);
    expect(lines('tokens')).not.toContain(OLD_SHARED);
    expect(lines('tokens')).toContain('child-of-old');
    expect(calls().some((c) => /auth\/token\/revoke( |$)/.test(c))).toBe(false);
    expect(calls().filter((c) => c.includes('auth/token/revoke-orphan'))).toHaveLength(1);
  });

  it('never passes the old shared token to vault as an argument, and not in the output', () => {
    writeFileSync(join(state, 'tokens'), `${OPERATOR}\n${OLD_SHARED}\n`);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status, res.stderr).toBe(0);
    expect(lines('revoked.log')).toEqual([OLD_SHARED]);
    expect(`${res.stdout}${res.stderr}${calls().join('\n')}`).not.toContain(OLD_SHARED);
  });

  it('warns about an older version it cannot read, whose token may still be valid', () => {
    expect(run('issue').status).toBe(0);
    const lost = stored('model-gateway', 1);
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    // Versions 1 and 2 of model-gateway were deleted: their tokens are still valid in Vault.
    rmSync(join(state, 'kv', 'magnet/model-gateway/vault', '1'));
    rmSync(join(state, 'kv', 'magnet/model-gateway/vault', '2'));
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('WARNING');
    expect(res.stderr).toContain('version 1 of magnet/model-gateway/vault');
    expect(res.stderr).toContain('2 older KV version(s)');
    expect(`${res.stdout}${res.stderr}`).not.toContain(lost);
    expect(lines('tokens')).toContain(lost);
    // The readable older versions of the other two services were still revoked.
    expect(res.stdout).toContain('revoked 4 previous token(s)');
  });

  it('does not warn when every older version could be read', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('WARNING');
  });

  it('never revokes a current token or the operator token, even when named as the old shared token', () => {
    expect(run('issue').status).toBe(0);
    const before = lines('tokens');
    for (const keep of [stored('egress-proxy'), OPERATOR]) {
      const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: keep });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('revoked 0 previous token(s)');
    }
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
    expect(lines('tokens')).toEqual(before);
  });

  it('is safe to repeat and skips a token that is already gone', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    expect(run('revoke-previous').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 0 previous token(s)');
    expect(lines('revoked.log')).toHaveLength(1);
  });

  it.each([
    ['a permission error', 'Code: 403. Errors: * 1 error occurred: * permission denied'],
    [
      'an expired or revoked operator token',
      'Code: 403. Errors: * 2 errors occurred: * permission denied * invalid token',
    ],
    [
      'a network error',
      'Error writing data to auth/token/lookup: dial tcp 127.0.0.1:1: connection refused',
    ],
  ])(
    'does not report a failed lookup (%s) as "already gone", and revokes nothing',
    (_name, err) => {
      for (const svc of SERVICES) seed(svc, OLD_SHARED);
      expect(run('issue').status).toBe(0);
      writeFileSync(join(state, 'lookup-fails'), `${err}\n`);
      const res = run('revoke-previous');
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain('already gone');
      expect(res.stderr).not.toContain('already gone');
      expect(res.stderr).toContain('could not look up a previous token');
      expect(res.stderr).toContain(
        '1 previous token(s) could not be looked up and were not revoked',
      );
      expect(res.stdout).toContain('revoked 0 previous token(s)');
      expect(lines('revoked.log')).toEqual([]);
      expect(lines('tokens')).toContain(OLD_SHARED);
      expect(`${res.stdout}${res.stderr}`).not.toContain(OLD_SHARED);
      // Once the lookup works again, the same run revokes it: nothing was lost by failing.
      rmSync(join(state, 'lookup-fails'));
      const again = run('revoke-previous');
      expect(again.status, again.stderr).toBe(0);
      expect(lines('revoked.log')).toEqual([OLD_SHARED]);
    },
  );

  it('exits 1 when the operator token died during the run, even if every lookup said "bad token"', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    rmSync(join(state, 'calls.log'));
    // The stand-in kills the operator token at the first lookup but still answers "bad token" for it.
    writeFileSync(join(state, 'kill-operator-on-lookup'), '');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the operator token) is no longer valid');
    expect(calls()).toContain('token lookup -self');
    // The failure output carries no token value: neither the old shared token nor the operator token.
    expect(res.stdout + res.stderr).not.toContain(OLD_SHARED);
    expect(res.stdout + res.stderr).not.toContain(OPERATOR);
  });

  it('checks the operator token with lookup -self and exits 0 when it is valid', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toContain('token lookup -self');
  });

  it('revokes nothing and fails when an entry is missing (issue was not run)', () => {
    seed('model-gateway', OLD_SHARED);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('run issue first');
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
    expect(lines('tokens')).toContain(OLD_SHARED);
  });

  it('does nothing harmful on a first install with no older versions', () => {
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 0 previous token(s)');
  });
});

describe('static wiring', () => {
  const sh = readFileSync(SCRIPT, 'utf8');

  it('is POSIX sh, fails on error and prints no token', () => {
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).toMatch(/^set -eu$/m);
    expect(sh).not.toMatch(/echo[^\n]*\$(token|now|prev|candidate|old_shared)\b/);
    expect(sh).not.toMatch(/-field=token[^\n]*\|\s*tee/);
  });

  it('never passes a token as an argument to vault (it would show in ps)', () => {
    expect(sh).not.toMatch(/vault token (revoke|lookup)(?! -accessor| -self)/);
    // `vault token revoke -mode=orphan -accessor` is rejected by the Vault CLI (#819).
    expect(sh).not.toMatch(/-mode=orphan\s+-accessor|-accessor\s+\S+\s+-mode=orphan/);
    expect(sh).not.toMatch(/auth\/token\/revoke token=/);
    expect(sh).toContain('auth/token/revoke-orphan');
    expect(sh).not.toMatch(/vault [^\n|&)]*"\$(token|now|prev|candidate|old_shared)"/);
  });

  it('syntax-checks with sh -n', () => {
    expect(spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' }).status).toBe(0);
  });
});
