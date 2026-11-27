/* eslint-disable max-lines -- every helm-issue-tokens case shares one stand-in vault and kubectl fixture */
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
 * #819 (ADR 0002), Helm: infra/vault/helm-issue-tokens.sh issues the three per-service tokens, records each
 * token's accessor (in the same KV write and in a ledger outside magnet/*) and revokes the tokens they
 * replace by accessor. A stand-in `vault` CLI keeps its state in files, so the real script runs end to end
 * without a Vault server. Nothing here talks to a real Vault.
 */
const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const SCRIPT = path('./vault/helm-issue-tokens.sh');
const POLICY_DIR = path('./vault/policies');
const SERVICES = ['model-gateway', 'oauth-broker', 'egress-proxy'] as const;
const OPERATOR = 'op-token';
const OLD_SHARED = 'old-shared-token';
const LEDGER = 'magnet-ops/vault-accessors';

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
const kvDir = (p: string): string => join(state, 'kv', p);
const currentVersion = (p: string): number => Number(lines(`kv/${p}/current`)[0] ?? 0);
const kvKey = (p: string, key: string, version?: number): string =>
  readFileSync(join(kvDir(p), String(version ?? currentVersion(p)), key), 'utf8').trim();
const stored = (svc: string, version?: number): string =>
  kvKey(`magnet/${svc}/vault`, 'token', version);
const storedAccessor = (svc: string, version?: number): string =>
  kvKey(`magnet/${svc}/vault`, 'accessor', version);
/** The accessors the ledger holds for a service (the current version of its `pending` key). */
const ledger = (svc: string): string[] =>
  existsSync(kvDir(`${LEDGER}/${svc}`))
    ? kvKey(`${LEDGER}/${svc}`, 'pending').split('\n').filter(Boolean)
    : [];
const accessorOf = (token: string): string =>
  readFileSync(join(state, `acc.${token}`), 'utf8').trim();
/** Seed an entry the way an operator did before accessors were recorded: a stored token that is valid in Vault. */
const seed = (svc: string, token: string): void => {
  const p = `magnet/${svc}/vault`;
  mkdirSync(join(kvDir(p), String(currentVersion(p) + 1)), { recursive: true });
  const n = currentVersion(p) + 1;
  writeFileSync(join(kvDir(p), String(n), 'token'), `${token}\n`);
  writeFileSync(join(kvDir(p), 'current'), `${n}\n`);
  // The same legacy token may sit in all three entries; it is one token with one accessor.
  if (!lines('tokens').includes(token)) {
    const accessor = token === OLD_SHARED ? 'acc-shared-seed' : `acc-legacy-${svc}`;
    register(token, accessor, 'true', 'default,magnet-services', 'token-magnet-services');
  }
};
const register = (
  token: string,
  accessor: string,
  orphan: string,
  policies: string,
  display: string,
): void => {
  const add = (file: string, line: string): void =>
    writeFileSync(join(state, file), `${lines(file).concat(line).join('\n')}\n`);
  add('tokens', token);
  add('ever', token);
  writeFileSync(join(state, `acc.${token}`), `${accessor}\n`);
  writeFileSync(join(state, `tok.${accessor}`), `${token}\n`);
  writeFileSync(
    join(state, `meta.${accessor}`),
    `orphan=${orphan}\npolicies=${policies}\ndisplay=${display}\n`,
  );
};
const setMeta = (accessor: string, orphan: string, policies: string, display: string): void =>
  writeFileSync(
    join(state, `meta.${accessor}`),
    `orphan=${orphan}\npolicies=${policies}\ndisplay=${display}\n`,
  );
const flag = (name: string, text = ''): void => writeFileSync(join(state, name), text);
const revokedAccessors = (): string[] => lines('revoked.log');
/** No token value that ever existed (or the operator or old shared token) is in the output or the call log. */
const expectNoTokenValues = (res: { stdout: string; stderr: string }): void => {
  const all = `${res.stdout}\n${res.stderr}\n${calls().join('\n')}`;
  for (const t of [...lines('ever'), OPERATOR, OLD_SHARED]) expect(all).not.toContain(t);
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
  writeFileSync(join(state, `acc.${OPERATOR}`), 'acc-operator\n');
  writeFileSync(join(state, 'tok.acc-operator'), `${OPERATOR}\n`);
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

  it('stores each accessor in the same write as its token, and appends it to the ledger', () => {
    const res = run('issue');
    expect(res.status, res.stderr).toBe(0);
    SERVICES.forEach((svc, i) => {
      expect(storedAccessor(svc)).toBe(`acc-${i + 1}`);
      expect(storedAccessor(svc)).toBe(accessorOf(stored(svc)));
      expect(ledger(svc)).toEqual([`acc-${i + 1}`]);
      // One KV version holds both keys; the ledger is outside magnet/*, which External Secrets reads.
      expect(existsSync(kvDir(`magnet/${svc}/vault`))).toBe(true);
      expect(existsSync(join(kvDir(`magnet/${svc}/vault`), '1', 'accessor'))).toBe(true);
      expect(existsSync(kvDir(`magnet/${LEDGER}/${svc}`))).toBe(false);
    });
    const puts = calls().filter((c) => c.startsWith('kv put'));
    expect(puts.filter((c) => c.includes('magnet-ops/'))).toHaveLength(3);
    for (const c of puts.filter((c) => c.includes(' magnet/'))) {
      expect(c).toContain('token=-');
      expect(c).toMatch(/accessor=acc-\d$/);
    }
    expect(res.stdout).toContain('accessor acc-1');
  });

  it('adds to an existing ledger with check-and-set and keeps the older accessors', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    expect(ledger('oauth-broker')).toEqual(['acc-2', 'acc-5']);
    const ledgerPuts = calls().filter((c) => c.startsWith('kv put') && c.includes('magnet-ops/'));
    expect(ledgerPuts.filter((c) => c.includes('-cas=0'))).toHaveLength(3);
    expect(ledgerPuts.filter((c) => c.includes('-cas=1'))).toHaveLength(3);
    // A lost race (the version moved after the read) is refused by the store, not overwritten.
    expect(ledgerPuts.every((c) => /-cas=\d/.test(c))).toBe(true);
  });

  it('never puts a token value in the output or on a command line', () => {
    seed('model-gateway', OLD_SHARED);
    const res = run('issue');
    expect(res.status, res.stderr).toBe(0);
    expectNoTokenValues(res);
    for (const svc of SERVICES) expect(`${res.stdout}${res.stderr}`).not.toContain(stored(svc));
    expect(calls().filter((c) => c.startsWith('kv put'))).toHaveLength(6);
    for (const c of calls().filter((c) => c.startsWith('kv put') && c.includes(' magnet/')))
      expect(c).toContain('token=-');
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

  it('sets the explicit max TTL to the TTL by default, and to VAULT_SERVICES_TOKEN_MAX_TTL when given', () => {
    expect(run('issue').status).toBe(0);
    for (const c of calls().filter((c) => c.startsWith('token create')))
      expect(c).toContain('-explicit-max-ttl=2160h');
    expect(run('issue', { VAULT_SERVICES_TOKEN_TTL: '30d' }).status).toBe(0);
    const last = calls()
      .filter((c) => c.startsWith('token create'))
      .slice(-3);
    for (const c of last) expect(c).toContain('-explicit-max-ttl=30d');
    expect(
      run('issue', { VAULT_SERVICES_TOKEN_TTL: '24h', VAULT_SERVICES_TOKEN_MAX_TTL: '90d' }).status,
    ).toBe(0);
    for (const c of calls()
      .filter((c) => c.startsWith('token create'))
      .slice(-3)) {
      expect(c).toContain('-ttl=24h');
      expect(c).toContain('-explicit-max-ttl=90d');
    }
  });

  it.each(['', '0', '0h', '00s', '24', 'h', '1.5h', '1w', '24h;x'])(
    'refuses VAULT_SERVICES_TOKEN_MAX_TTL=%j before any Vault call',
    (ttl) => {
      const res = run('issue', { VAULT_SERVICES_TOKEN_MAX_TTL: ttl });
      if (ttl === '') {
        expect(res.status, res.stderr).toBe(0);
        return;
      }
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('VAULT_SERVICES_TOKEN_MAX_TTL');
      expect(calls()).toEqual([]);
    },
  );

  it('revokes a token again by accessor when it could not be stored, and stops', () => {
    flag('kv-put-fails');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not store');
    expect(res.stderr).toContain('it was revoked again (accessor acc-1)');
    expect(lines('tokens')).toEqual([OPERATOR]);
    expect(revokedAccessors()).toEqual(['acc-1']);
    expect(calls().filter((c) => c.startsWith('token create'))).toHaveLength(1);
    // A token that was not stored is not put in the ledger.
    expect(ledger('model-gateway')).toEqual([]);
    expectNoTokenValues(res);
  });

  it('says the token is still valid, with its accessor, when it could neither be stored nor revoked', () => {
    flag('kv-put-fails');
    flag('revoke-fails');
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
    expect(ledger('model-gateway')).toEqual([]);
    expectNoTokenValues(res);
  });

  it('keeps a stored token valid when only the ledger write fails, names its accessor and exits 1', () => {
    flag('ledger-put-fails');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('accessor acc-1');
    expect(res.stderr).toContain('ledger');
    expect(res.stderr).toContain('stored at magnet/model-gateway/vault and valid');
    // The token is stored and may be in use: it is not revoked.
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
    expect(lines('tokens')).toContain(stored('model-gateway'));
    expect(storedAccessor('model-gateway')).toBe('acc-1');
    expectNoTokenValues(res);
  });

  it('keeps a stored token valid when the ledger cannot be read, and exits 1', () => {
    flag('ledger-read-fails', 'x');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('accessor acc-1');
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
  });

  it('revokes a token that came back without an accessor (it cannot be recorded) and stops', () => {
    flag('no-accessor');
    const res = run('issue');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no accessor');
    expect(lines('tokens')).toEqual([OPERATOR]);
    expect(calls().filter((c) => c.startsWith('kv put'))).toEqual([]);
    expectNoTokenValues(res);
  });

  it.each(['24', '0h', '000d', 'h', '1w', '-1h', '24h;rm', '2 h'])(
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
    expect(revokedAccessors()).toEqual([accessorOf(OLD_SHARED)]);
    expect(lines('tokens')).toEqual([OPERATOR, ...fresh]);
    expectNoTokenValues(res);
  });

  it('revokes a shared token that was never stored, given as VAULT_OLD_SHARED_TOKEN', () => {
    register(OLD_SHARED, 'acc-shared', 'true', 'default,magnet-services', 'token-magnet-services');
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status, res.stderr).toBe(0);
    expect(revokedAccessors()).toEqual(['acc-shared']);
    expect(lines('tokens')).not.toContain(OLD_SHARED);
    expect(lines('tokens')).toHaveLength(4);
    expectNoTokenValues(res);
  });

  it('revokes the tokens of every older version after two issues in a row, and empties the ledger of them', () => {
    expect(run('issue').status).toBe(0);
    const first = SERVICES.map((s) => stored(s, 1));
    expect(run('issue').status).toBe(0);
    const second = SERVICES.map((s) => stored(s));
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 3 previous token(s)');
    const left = lines('tokens');
    for (const t of first) expect(left).not.toContain(t);
    for (const t of second) expect(left).toContain(t);
    expect(left).toContain(OPERATOR);
    for (const svc of SERVICES) expect(ledger(svc)).toEqual([storedAccessor(svc)]);
    expect(calls().filter((c) => c.includes('auth/token/revoke-accessor'))).toHaveLength(3);
    expectNoTokenValues(res);
  });

  it('revokes a token whose KV version was destroyed, through the ledger', () => {
    expect(run('issue').status).toBe(0);
    const lost = stored('model-gateway', 1);
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    // Versions 1 and 2 of model-gateway were destroyed: their tokens are still valid in Vault.
    rmSync(join(kvDir('magnet/model-gateway/vault'), '1'), { recursive: true });
    rmSync(join(kvDir('magnet/model-gateway/vault'), '2'), { recursive: true });
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    // The two unreadable versions are still reported (the ledger found their tokens, the script cannot know).
    expect(res.stderr).toContain('WARNING');
    expect(res.stderr).toContain('version 1 of magnet/model-gateway/vault');
    expect(res.stderr).toContain('2 older KV version(s)');
    expect(res.stdout).toContain('revoked 6 previous token(s)');
    expect(lines('tokens')).not.toContain(lost);
    expect(lines('tokens')).toHaveLength(4);
    expect(ledger('model-gateway')).toEqual([storedAccessor('model-gateway')]);
    expectNoTokenValues(res);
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

  it('keeps a current entry that has no accessor yet (stored before accessors were recorded)', () => {
    for (const svc of SERVICES) seed(svc, `legacy-${svc}`);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 0 previous token(s)');
    expect(lines('tokens')).toHaveLength(4);
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
  });

  it.each([
    [
      'a non-orphan token (its children would go too)',
      'false',
      'default,magnet-model-gateway',
      'token-magnet-model-gateway',
      'not an orphan',
    ],
    [
      'a token with an extra policy',
      'true',
      'default,magnet-model-gateway,admin',
      'token-magnet-model-gateway',
      'policies are not exactly',
    ],
    [
      'a token with a policy of another service',
      'true',
      'default,magnet-oauth-broker',
      'token-magnet-model-gateway',
      'policies are not exactly',
    ],
    [
      'a token with no default policy',
      'true',
      'magnet-model-gateway',
      'token-magnet-model-gateway',
      'policies are not exactly',
    ],
    [
      'a token with another display name',
      'true',
      'default,magnet-model-gateway',
      'token-somebody-else',
      'display name',
    ],
  ])(
    'reports and leaves %s, and revokes the plain ones',
    (_name, orphan, policies, display, reason) => {
      expect(run('issue').status).toBe(0);
      expect(run('issue').status).toBe(0);
      const odd = 'acc-1';
      setMeta(odd, orphan, policies, display);
      const res = run('revoke-previous');
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toContain(`accessor ${odd} was NOT revoked`);
      expect(res.stderr).toContain(reason);
      expect(res.stdout).toContain('revoked 2 previous token(s)');
      expect(revokedAccessors()).not.toContain(odd);
      expect(lines('tokens')).toContain('tok-1-magnet-model-gateway');
      expect(lines('tokens')).not.toContain('tok-2-magnet-oauth-broker');
      // It stays in the ledger: it was not revoked.
      expect(ledger('model-gateway')).toEqual([odd, 'acc-4']);
      expectNoTokenValues(res);
    },
  );

  it('does not let a legacy shared token with a wider policy than magnet-services be revoked', () => {
    register(OLD_SHARED, 'acc-shared', 'true', 'default,root', 'token-magnet-services');
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('accessor acc-shared was NOT revoked');
    expect(lines('tokens')).toContain(OLD_SHARED);
    expectNoTokenValues(res);
  });

  it('is safe to repeat and skips a token that is already gone', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    expect(run('revoke-previous').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('revoked 0 previous token(s)');
    expect(revokedAccessors()).toHaveLength(1);
  });

  it('counts an invalid accessor as already gone, drops it from the ledger and exits 0', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    // The first tokens expired in Vault: their accessors are no longer valid.
    writeFileSync(
      join(state, 'tokens'),
      `${[OPERATOR, ...SERVICES.map((s) => stored(s))].join('\n')}\n`,
    );
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('already gone');
    expect(res.stdout).toContain('revoked 0 previous token(s)');
    expect(res.stderr).not.toContain('WARNING');
    for (const svc of SERVICES) expect(ledger(svc)).toEqual([storedAccessor(svc)]);
  });

  it.each([
    ['a permission error', 'Code: 403. Errors: * 1 error occurred: * permission denied'],
    [
      'an expired or revoked operator token',
      'Code: 403. Errors: * 2 errors occurred: * permission denied * invalid token',
    ],
    [
      'a network error',
      'Error writing data to auth/token/lookup-accessor: dial tcp 127.0.0.1:1: connection refused',
    ],
  ])(
    'does not report a failed lookup by accessor (%s) as "already gone", revokes nothing and keeps the ledger',
    (_name, err) => {
      expect(run('issue').status).toBe(0);
      expect(run('issue').status).toBe(0);
      flag('lookup-accessor-fails', `${err}\n`);
      const res = run('revoke-previous');
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain('already gone');
      expect(res.stderr).not.toContain('already gone');
      expect(res.stderr).toContain('could not look up the previous token with accessor acc-1');
      expect(res.stderr).toContain(
        '3 previous token(s) could not be looked up and were not revoked',
      );
      expect(res.stdout).toContain('revoked 0 previous token(s)');
      expect(revokedAccessors()).toEqual([]);
      expect(ledger('model-gateway')).toEqual(['acc-1', 'acc-4']);
      expect(lines('tokens')).toContain('tok-1-magnet-model-gateway');
      expectNoTokenValues(res);
      // Once the lookup works again, the same run revokes them: nothing was lost by failing.
      rmSync(join(state, 'lookup-accessor-fails'));
      const again = run('revoke-previous');
      expect(again.status, again.stderr).toBe(0);
      expect(revokedAccessors()).toHaveLength(3);
      expect(ledger('model-gateway')).toEqual(['acc-4']);
    },
  );

  it('exits 1 and revokes nothing for a legacy token whose lookup fails with a permission error', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    flag('lookup-fails', 'Code: 403. Errors: * 1 error occurred: * permission denied\n');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('already gone');
    expect(res.stderr).toContain('could not look up the token in version 1');
    expect(revokedAccessors()).toEqual([]);
    expect(lines('tokens')).toContain(OLD_SHARED);
    expectNoTokenValues(res);
    rmSync(join(state, 'lookup-fails'));
    expect(run('revoke-previous').status).toBe(0);
    expect(revokedAccessors()).toEqual([accessorOf(OLD_SHARED)]);
  });

  it('exits 1 and keeps the ledger entry when the revoke itself fails', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    flag('revoke-fails');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('3 previous token(s) could not be revoked');
    expect(res.stdout).toContain('revoked 0 previous token(s)');
    expect(ledger('model-gateway')).toEqual(['acc-1', 'acc-4']);
    expect(lines('tokens')).toContain('tok-1-magnet-model-gateway');
  });

  it('exits 1 when a ledger cannot be read, but still revokes what the KV versions name', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    flag('ledger-read-fails', 'x');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('3 ledger(s) could not be read');
    expect(res.stdout).toContain('revoked 3 previous token(s)');
    expect(ledger('model-gateway')).toEqual(['acc-1', 'acc-4']);
  });

  it('exits 1 when the operator token died during the run', () => {
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    rmSync(join(state, 'calls.log'));
    // The stand-in kills the operator token at the first lookup of an accessor.
    flag('kill-operator-on-lookup');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the operator token) is no longer valid');
    expect(calls()).toContain('read auth/token/lookup-self');
    expectNoTokenValues(res);
  });

  it('stops before any revoke when the operator token cannot be looked up', () => {
    expect(run('issue').status).toBe(0);
    flag('operator-dead');
    const res = run('revoke-previous');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cannot be looked up');
    expect(calls().some((c) => c.includes('auth/token/revoke'))).toBe(false);
  });

  it('checks the operator token with lookup-self and exits 0 when it is valid', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous');
    expect(res.status, res.stderr).toBe(0);
    expect(calls()).toContain('read auth/token/lookup-self');
  });

  it('revokes nothing and fails when an entry is missing (issue was not run)', () => {
    seed('model-gateway', OLD_SHARED);
    register(OLD_SHARED, 'acc-shared', 'true', 'default,magnet-services', 'token-magnet-services');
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

  it('is done by accessor: it never uses the revoke-orphan path and never passes a token as an argument', () => {
    for (const svc of SERVICES) seed(svc, OLD_SHARED);
    expect(run('issue').status).toBe(0);
    expect(run('issue').status).toBe(0);
    const res = run('revoke-previous', { VAULT_OLD_SHARED_TOKEN: OLD_SHARED });
    expect(res.status, res.stderr).toBe(0);
    expect(calls().some((c) => c.includes('revoke-orphan'))).toBe(false);
    expect(calls().filter((c) => c.includes('auth/token/revoke-accessor'))).toHaveLength(4);
    for (const c of calls().filter((c) => c.includes('auth/token/lookup '))) {
      expect(c).toMatch(/token=-$/);
    }
    expectNoTokenValues(res);
  });
});

describe('static wiring', () => {
  const sh = readFileSync(SCRIPT, 'utf8');

  it('is POSIX sh, fails on error and prints no token or token JSON', () => {
    expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
    expect(sh).toMatch(/^set -eu$/m);
    expect(sh).not.toMatch(/echo[^\n]*\$(token|now|prev|candidate|old_shared)\b/);
    // The JSON of token create and lookup holds the token: it stays in a variable.
    expect(sh).not.toMatch(/echo[^\n]*\$(created|info|op_json|aot_out|lookup_err)\b/);
    expect(sh).not.toMatch(/printf[^\n]*\$(created|info|op_json|aot_out)\b[^\n|]*>&2/);
    expect(sh).not.toMatch(/-field=token[^\n]*\|\s*tee/);
  });

  it('never passes a token as an argument to vault (it would show in ps)', () => {
    expect(sh).not.toMatch(/vault token (revoke|lookup)(?! -accessor| -self)/);
    // `vault token revoke -mode=orphan -accessor` is rejected by the Vault CLI (#819).
    expect(sh).not.toMatch(/-mode=orphan\s+-accessor|-accessor\s+\S+\s+-mode=orphan/);
    expect(sh).not.toMatch(/auth\/token\/revoke token=/);
    expect(sh).not.toMatch(/auth\/token\/lookup token=[^-]/);
    expect(sh).toContain('auth/token/revoke-accessor');
    expect(sh).not.toMatch(/vault [^\n|&)]*"\$(token|now|prev|candidate|old_shared)"/);
  });

  it('reads the accessor and the JSON from vault in the variables only', () => {
    expect(sh).toMatch(/vault token create [^\n]*-format=json/);
    // A ledger line is removed as a fixed string: an accessor may hold a '.', which a regex would read as any character.
    expect(sh).toMatch(/grep -vxF -e "\$2"/);
    expect(sh).toMatch(/vault write -format=json auth\/token\/lookup token=-/);
    expect(sh).toMatch(/vault write -format=json auth\/token\/lookup-accessor accessor=/);
  });

  it('syntax-checks with sh -n', () => {
    expect(spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' }).status).toBe(0);
  });
});
