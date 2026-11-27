import { CompactSign, exportJWK, generateKeyPair } from 'jose';
import type { JWK, CryptoKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LICENSE_KEY_MAX_CHARS,
  LICENSE_KEY_TYP,
  LICENSE_PUBLIC_KEYS,
  LICENSE_REVOKED_KEY_IDS,
  computeLicenseStatus,
  normalizeLicenseKey,
  verifyLicenseKey,
} from './license.js';
import type { LicenseKeyResult } from './license.js';

const DAY = 86_400;
const NOW = 1_800_000_000;
const KID = 'test-2026';

const goodClaims = {
  key_id: 'key-001',
  holder: 'Acme Ltd',
  tier: 'paid',
  max_accounts: 50,
  issued_at: NOW - 10 * DAY,
  expires_at: NOW + 355 * DAY,
  offline: false,
};

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let keys: ReadonlyMap<string, JWK>;

beforeAll(async () => {
  // Throw-away keypairs made per run: no signing key is stored in the repo.
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  const other = await generateKeyPair('EdDSA', { extractable: true });
  privateKey = pair.privateKey;
  otherPrivateKey = other.privateKey;
  keys = new Map([[KID, await exportJWK(pair.publicKey)]]);
});

async function sign(
  payload: unknown,
  header: Record<string, unknown> = {},
  key: CryptoKey = privateKey,
): Promise<string> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new CompactSign(new TextEncoder().encode(body))
    .setProtectedHeader({ alg: 'EdDSA', typ: LICENSE_KEY_TYP, kid: KID, ...header })
    .sign(key);
}

function b64url(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString(
    'base64url',
  );
}

async function check(raw: string | undefined): Promise<LicenseKeyResult> {
  return verifyLicenseKey(raw, { publicKeys: keys });
}

describe('verifyLicenseKey: accepted', () => {
  it('returns the claims of a correctly signed key', async () => {
    const result = await check(await sign(goodClaims));
    expect(result).toEqual({
      ok: true,
      claims: {
        keyId: 'key-001',
        holder: 'Acme Ltd',
        tier: 'paid',
        maxAccounts: 50,
        issuedAt: goodClaims.issued_at,
        expiresAt: goodClaims.expires_at,
        offline: false,
      },
    });
  });

  it('accepts a null account band and every tier', async () => {
    for (const tier of ['free', 'evaluation', 'paid']) {
      const result = await check(await sign({ ...goodClaims, tier, max_accounts: null }));
      expect(result).toMatchObject({ ok: true, claims: { tier, maxAccounts: null } });
    }
  });

  it('strips whitespace, so a key wrapped by an email or ending in a newline still works', async () => {
    const key = await sign(goodClaims);
    const wrapped = `  ${key.slice(0, 40)}\r\n${key.slice(40, 90)}\n ${key.slice(90)}\n`;
    expect(normalizeLicenseKey(wrapped)).toBe(key);
    expect((await check(wrapped)).ok).toBe(true);
  });

  it('does not judge expiry: an expired key still verifies', async () => {
    const result = await check(
      await sign({ ...goodClaims, issued_at: NOW - 400 * DAY, expires_at: NOW - 35 * DAY }),
    );
    expect(result.ok).toBe(true);
  });
});

describe('verifyLicenseKey: refused', () => {
  it('reports unset, empty and whitespace-only input as empty', async () => {
    for (const raw of [undefined, '', ' \n\t ']) {
      expect(await check(raw)).toEqual({ ok: false, reason: 'empty' });
    }
  });

  it('refuses input over 4 KB without parsing it', async () => {
    const big = 'a'.repeat(LICENSE_KEY_MAX_CHARS + 1);
    expect(await check(big)).toEqual({ ok: false, reason: 'too_large' });
    // Whitespace padding does not get a huge input past the cap, and a huge raw input is not scanned.
    expect(await check(' '.repeat(100_000))).toEqual({ ok: false, reason: 'too_large' });
    const longValid = await sign({ ...goodClaims, holder: 'x'.repeat(LICENSE_KEY_MAX_CHARS) });
    expect(await check(longValid)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('never throws on a non-string value, whatever the caller types say', async () => {
    const untyped = verifyLicenseKey as (raw: unknown, options?: object) => Promise<unknown>;
    expect(await untyped(null, { publicKeys: keys })).toEqual({ ok: false, reason: 'empty' });
    for (const raw of [
      42,
      0,
      true,
      {},
      [],
      ['a.b.c'],
      Symbol('k'),
      () => 'a.b.c',
      new String('a.b.c'),
    ]) {
      expect(await untyped(raw, { publicKeys: keys })).toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses text that is not a compact JWS', async () => {
    for (const raw of ['not a key', 'a.b', 'a.b.c.d', 'a.b.c!', '....']) {
      expect(await check(raw)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(await check('a.b.c')).toMatchObject({ ok: false });
  });

  it('refuses alg none and HS256 tokens', async () => {
    const none = `${b64url({ alg: 'none', typ: LICENSE_KEY_TYP, kid: KID })}.${b64url(goodClaims)}.`;
    expect((await check(none)).ok).toBe(false);
    const noneSigned = `${b64url({ alg: 'none', typ: LICENSE_KEY_TYP, kid: KID })}.${b64url(goodClaims)}.AAAA`;
    expect(await check(noneSigned)).toEqual({ ok: false, reason: 'header' });
    const hs = `${b64url({ alg: 'HS256', typ: LICENSE_KEY_TYP, kid: KID })}.${b64url(goodClaims)}.AAAA`;
    expect(await check(hs)).toEqual({ ok: false, reason: 'header' });
  });

  it('refuses a missing or different typ', async () => {
    const noTyp = new CompactSign(new TextEncoder().encode(JSON.stringify(goodClaims)))
      .setProtectedHeader({ alg: 'EdDSA', kid: KID })
      .sign(privateKey);
    expect(await check(await noTyp)).toEqual({ ok: false, reason: 'header' });
    expect(await check(await sign(goodClaims, { typ: 'JWT' }))).toEqual({
      ok: false,
      reason: 'header',
    });
  });

  it('refuses a header that points at or embeds a key', async () => {
    const attacker = await generateKeyPair('EdDSA', { extractable: true });
    const attackerJwk = await exportJWK(attacker.publicKey);
    const embedded = await sign(goodClaims, { jwk: attackerJwk }, attacker.privateKey);
    expect(await check(embedded)).toEqual({ ok: false, reason: 'header' });
    for (const extra of [
      { jku: 'https://evil.example/keys.json' },
      { x5u: 'https://evil.example/cert.pem' },
      { x5c: ['AAAA'] },
      { x5t: 'AAAA' },
      { 'x5t#S256': 'AAAA' },
    ]) {
      expect(await check(await sign(goodClaims, extra))).toEqual({ ok: false, reason: 'header' });
    }
    // A hand-built header: the signing library refuses to make one with an unknown critical name.
    // The payload is real and the signature is junk: the header check must stop it first.
    const payload = b64url(goodClaims);
    const crit = `${b64url({ alg: 'EdDSA', typ: LICENSE_KEY_TYP, kid: KID, crit: ['exp'], exp: 1 })}.${payload}.AAAA`;
    expect(await check(crit)).toEqual({ ok: false, reason: 'header' });
    const b64 = `${b64url({ alg: 'EdDSA', typ: LICENSE_KEY_TYP, kid: KID, b64: false, crit: ['b64'] })}.${payload}.AAAA`;
    expect(await check(b64)).toEqual({ ok: false, reason: 'header' });
  });

  it('refuses an unknown or missing kid, even when the signature is fine', async () => {
    expect(await check(await sign(goodClaims, { kid: 'other' }))).toEqual({
      ok: false,
      reason: 'unknown_kid',
    });
    expect(await check(await sign(goodClaims, { kid: 7 }))).toEqual({
      ok: false,
      reason: 'unknown_kid',
    });
    const noKid = new CompactSign(new TextEncoder().encode(JSON.stringify(goodClaims)))
      .setProtectedHeader({ alg: 'EdDSA', typ: LICENSE_KEY_TYP })
      .sign(privateKey);
    expect(await check(await noKid)).toEqual({ ok: false, reason: 'unknown_kid' });
  });

  it('refuses a key signed by another private key', async () => {
    expect(await check(await sign(goodClaims, {}, otherPrivateKey))).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('refuses a tampered payload', async () => {
    const [h, , s] = (await sign(goodClaims)).split('.');
    const forged = `${h}.${b64url({ ...goodClaims, tier: 'free', holder: 'Mallory' })}.${s}`;
    expect(await check(forged)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses claims that are missing, mistyped or inconsistent', async () => {
    const noHolder: Record<string, unknown> = { ...goodClaims };
    delete noHolder.holder;
    const cases: unknown[] = [
      noHolder,
      { ...goodClaims, tier: 'platinum' },
      { ...goodClaims, max_accounts: -1 },
      { ...goodClaims, max_accounts: '50' },
      { ...goodClaims, offline: 'no' },
      { ...goodClaims, expires_at: goodClaims.issued_at },
      { ...goodClaims, expires_at: 'never' },
      [],
      'null',
    ];
    for (const payload of cases) {
      expect(await check(await sign(payload))).toEqual({ ok: false, reason: 'claims' });
    }
  });

  it('refuses a signed payload that is not JSON', async () => {
    expect(await check(await sign('not json'))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a withdrawn key_id and names it', async () => {
    const result = await verifyLicenseKey(await sign(goodClaims), {
      publicKeys: keys,
      revokedKeyIds: new Set(['key-001']),
    });
    expect(result).toEqual({ ok: false, reason: 'revoked', keyId: 'key-001' });
  });

  it('never throws, whatever the input', async () => {
    for (const raw of ['\u0000', 'é.é.é', '{}', 'eyJ.eyJ.eyJ', 'e30.e30.e30', 'a'.repeat(5000)]) {
      await expect(check(raw)).resolves.toMatchObject({ ok: false });
    }
  });
});

describe('embedded defaults', () => {
  it('ships no private key and, until the owner publishes one, no public key', async () => {
    expect(LICENSE_PUBLIC_KEYS.size).toBe(0);
    expect(LICENSE_REVOKED_KEY_IDS.size).toBe(0);
    for (const jwk of LICENSE_PUBLIC_KEYS.values()) expect(jwk).not.toHaveProperty('d');
    // With the default (empty) key map every key is refused, so a fresh build is never "valid".
    expect(await verifyLicenseKey(await sign(goodClaims))).toEqual({
      ok: false,
      reason: 'unknown_kid',
    });
  });
});

describe('computeLicenseStatus', () => {
  const start = NOW - 10 * DAY;
  const ok = (expiresAt: number): LicenseKeyResult => ({
    ok: true,
    claims: {
      keyId: 'k',
      holder: 'Acme',
      tier: 'free',
      maxAccounts: null,
      issuedAt: NOW - 400 * DAY,
      expiresAt,
      offline: false,
    },
  });
  const empty: LicenseKeyResult = { ok: false, reason: 'empty' };

  it('is trial for the first 30 days without a key, with the end date', () => {
    expect(computeLicenseStatus(empty, NOW, start)).toEqual({
      state: 'trial',
      trialEndsAt: start + 30 * DAY,
    });
    expect(computeLicenseStatus(empty, start + 30 * DAY - 1, start).state).toBe('trial');
  });

  it('clamps a first start in the future, so the trial is never longer than 30 days from now', () => {
    expect(computeLicenseStatus(empty, NOW, NOW + 100 * DAY)).toEqual({
      state: 'trial',
      trialEndsAt: NOW + 30 * DAY,
    });
    // A first start equal to now is the boundary: still 30 days.
    expect(computeLicenseStatus(empty, NOW, NOW)).toEqual({
      state: 'trial',
      trialEndsAt: NOW + 30 * DAY,
    });
    // A past first start is not changed by the clamp.
    expect(computeLicenseStatus(empty, NOW, start)).toEqual({
      state: 'trial',
      trialEndsAt: start + 30 * DAY,
    });
  });

  it('is unregistered from day 30 without a key', () => {
    expect(computeLicenseStatus(empty, start + 30 * DAY, start)).toEqual({
      state: 'unregistered',
    });
  });

  it('is invalid when a key is set but refused, also during the trial', () => {
    for (const reason of ['too_large', 'malformed', 'header', 'signature', 'revoked'] as const) {
      expect(computeLicenseStatus({ ok: false, reason }, NOW, start)).toEqual({ state: 'invalid' });
    }
  });

  it('is valid until expiry, grace for 30 days, then expired', () => {
    const expiresAt = NOW + 100;
    const result = ok(expiresAt);
    expect(computeLicenseStatus(result, NOW, start).state).toBe('valid');
    expect(computeLicenseStatus(result, expiresAt - 1, start).state).toBe('valid');
    const grace = computeLicenseStatus(result, expiresAt, start);
    expect(grace).toMatchObject({ state: 'grace', graceEndsAt: expiresAt + 30 * DAY });
    expect(computeLicenseStatus(result, expiresAt + 30 * DAY - 1, start).state).toBe('grace');
    expect(computeLicenseStatus(result, expiresAt + 30 * DAY, start).state).toBe('expired');
  });

  it('keeps the claims for valid, grace and expired, and none for the others', () => {
    expect(computeLicenseStatus(ok(NOW + 1), NOW, start).claims?.holder).toBe('Acme');
    expect(computeLicenseStatus(ok(NOW - 1), NOW, start).claims?.holder).toBe('Acme');
    expect(computeLicenseStatus(ok(NOW - 99 * DAY), NOW, start).claims?.holder).toBe('Acme');
    expect(computeLicenseStatus(empty, NOW, start)).not.toHaveProperty('claims');
  });
});
