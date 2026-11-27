import { formatDate, offersKeySection, parseLicense, registrationHref } from './licenseModel';

describe('parseLicense', () => {
  it.each([undefined, null, 'valid', 7, [], {}, { state: 'bogus' }, { state: 3 }])(
    'gives null for %j',
    (raw) => {
      expect(parseLicense(raw)).toBeNull();
    },
  );

  it.each(['trial', 'unregistered', 'valid', 'grace', 'expired', 'invalid'])(
    'accepts the state %s with no other field',
    (state) => {
      expect(parseLicense({ state })).toMatchObject({ state, holder: undefined });
    },
  );

  it('keeps the fields of an admin license', () => {
    expect(
      parseLicense({
        state: 'valid',
        holder: 'Acme',
        tier: 'paid',
        maxAccounts: 50,
        keyId: 'k',
        expiresAt: '2027-01-01T00:00:00.000Z',
        instanceId: 'i',
        keySource: 'environment',
      }),
    ).toMatchObject({ holder: 'Acme', tier: 'paid', maxAccounts: 50, keyId: 'k', instanceId: 'i' });
  });

  it('drops fields of the wrong type or value', () => {
    const license = parseLicense({
      state: 'valid',
      holder: 5,
      tier: 'platinum',
      maxAccounts: null,
      keyId: '',
      expiresAt: {},
    });
    expect(license).toEqual({
      state: 'valid',
      holder: undefined,
      tier: undefined,
      maxAccounts: undefined,
      keyId: undefined,
      expiresAt: undefined,
      trialEndsAt: undefined,
      graceEndsAt: undefined,
      instanceId: undefined,
      keySource: undefined,
    });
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
  const now = Date.parse('2026-11-20T00:00:00Z');
  it('is true for a valid key without a known end', () => {
    expect(offersKeySection({ state: 'valid' }, now)).toBe(true);
  });
  it('is false only for a valid key with more than 30 days left', () => {
    expect(offersKeySection({ state: 'valid', expiresAt: '2027-01-01T00:00:00Z' }, now)).toBe(
      false,
    );
    expect(offersKeySection({ state: 'valid', expiresAt: '2026-12-20T00:00:00Z' }, now)).toBe(true);
    expect(offersKeySection({ state: 'expired', expiresAt: '2030-01-01T00:00:00Z' }, now)).toBe(
      true,
    );
  });
});

describe('registrationHref', () => {
  it('has no body text when the server gave no instance ID', () => {
    expect(registrationHref(undefined)).toMatch(/&body=$/);
  });
});
