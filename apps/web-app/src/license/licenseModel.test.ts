import type { License } from '../apiTypes';
import {
  formatDate,
  keyProblem,
  offersKeySection,
  parseLicense,
  registerHref,
} from './licenseModel';

describe('parseLicense', () => {
  it.each([undefined, null, 'active', 7, [], {}, { state: 'bogus' }, { state: 3 }])(
    'gives null for %j',
    (raw) => {
      expect(parseLicense(raw)).toBeNull();
    },
  );

  it.each(['unregistered', 'active', 'expired', 'revoked', 'invalid'])(
    'accepts the state %s with no other field',
    (state) => {
      expect(parseLicense({ state })).toMatchObject({ state, keyId: undefined });
    },
  );

  it('keeps the fields of an admin license', () => {
    const admin = {
      state: 'active',
      tier: 'team',
      maxAccounts: 50,
      keyId: 'k',
      leaseKeyId: 'old',
      expiresAt: '2027-01-01T00:00:00.000Z',
      lastRenewalOk: false,
      lastAttemptAt: '2026-11-20T00:00:00.000Z',
      lastSuccessAt: '2026-11-19T00:00:00.000Z',
      licenseServerUrl: 'https://license.example',
      instanceId: 'i',
      keySource: 'environment',
    };
    expect(parseLicense(admin)).toEqual({ ...admin, reason: undefined });
  });

  it.each(['malformed_key', 'unknown_key', 'bound_elsewhere', 'clock_rollback'])(
    'keeps the reason %s',
    (reason) => {
      expect(parseLicense({ state: 'invalid', reason })?.reason).toBe(reason);
    },
  );

  it('drops fields of the wrong type or value, and nulls', () => {
    const license = parseLicense({
      state: 'invalid',
      reason: 'other',
      tier: 5,
      maxAccounts: null,
      keyId: '',
      expiresAt: {},
      lastRenewalOk: null,
      lastAttemptAt: null,
      licenseServerUrl: null,
    });
    expect(Object.values(license ?? {}).filter((value) => value !== undefined)).toEqual([
      'invalid',
    ]);
  });
});

describe('formatDate', () => {
  it('formats a date only, in UTC', () => {
    expect(formatDate('2026-12-03T23:59:59.000Z')).toMatch(/3/);
    expect(formatDate('2026-12-03T23:59:59.000Z')).not.toMatch(/:/);
  });

  it('gives undefined for a missing or invalid date', () => {
    expect(formatDate(undefined)).toBeUndefined();
    expect(formatDate('nope')).toBeUndefined();
  });
});

describe('offersKeySection', () => {
  it('is false only for an active license of the key in use', () => {
    expect(offersKeySection({ state: 'active' })).toBe(false);
    expect(offersKeySection({ state: 'active', keyId: 'k', leaseKeyId: 'k' })).toBe(false);
    expect(offersKeySection({ state: 'active', reason: 'unknown_key' })).toBe(true);
    for (const state of ['unregistered', 'expired', 'revoked', 'invalid'] as const) {
      expect(offersKeySection({ state })).toBe(true);
    }
  });
});

describe('keyProblem', () => {
  const OLD: License = { state: 'active', leaseKeyId: 'old', keySource: 'settings' };
  it.each<[string, License, ReturnType<typeof keyProblem>]>([
    ['the lease of the key in use', { ...OLD, keyId: 'old' }, undefined],
    ['an older server without leaseKeyId', { state: 'active', keyId: 'k' }, undefined],
    ['a rejection reason', { ...OLD, keyId: 'new', reason: 'bound_elsewhere' }, 'bound_elsewhere'],
    ['a new key not accepted yet', { ...OLD, keyId: 'new' }, 'not_accepted'],
    ['a malformed key', { ...OLD, keySource: 'environment' }, 'malformed_key'],
    ['a removed key', { ...OLD, keySource: 'none' }, 'no_key'],
    ['a state other than active', { ...OLD, state: 'invalid', reason: 'unknown_key' }, undefined],
  ])('%s', (_name, license, problem) => {
    expect(keyProblem(license)).toBe(problem);
  });
});

describe('registerHref', () => {
  it.each([
    ['https://license.example', 'https://license.example/register'],
    ['https://license.example/base/', 'https://license.example/base/register'],
    ['http://localhost:8080', 'http://localhost:8080/register'],
  ])('%s gives %s', (url, href) => {
    expect(registerHref(url)).toBe(href);
  });

  it.each([undefined, 'javascript:alert(1)', 'mailto:a@b.example', 'license.example'])(
    'gives no link for %s',
    (url) => {
      expect(registerHref(url)).toBeUndefined();
    },
  );
});
