import { calculateJwkThumbprint, CompactSign, exportJWK, generateKeyPair } from 'jose';
import type { JWK, CryptoKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  LEASE_JWS_TYP,
  LICENSE_KEY_MAX_CHARS,
  LICENSE_PUBLIC_KEYS,
  checkLeaseTime,
  computeKeyId,
  computeLicenseStatus,
  normalizeLicenseKey,
  verifyLeaseToken,
  verifyStoredLease,
} from './license.js';
import type { LeaseClaims, LicenseStatusInput, NormalizedLicenseKey } from './license.js';

const NOW = 1_800_000_000;
const WEEK = 604_800;
// Fixed vector: key_id of this key, computed independently with `openssl dgst -sha256`.
const KEY = `mlk_${'A'.repeat(43)}`;
const KEY_ID = 'oIXogMQoQHUqn_sh';
const INSTANCE = '7d0c1f7e-3c2a-4b8e-9f41-2a5d6c7b8e90';
const OTHER_INSTANCE = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
const EXPECTED = { keyId: KEY_ID, instanceId: INSTANCE };

const lease = {
  key_id: KEY_ID,
  instance_id: INSTANCE,
  tier: 'free',
  max_accounts: 3,
  issued_at: NOW - 100,
  expires_at: NOW - 100 + WEEK,
  server_time: NOW - 100,
};
const active = { status: 'active', lease };
const revoked = (reason: string) => ({
  status: 'revoked',
  reason,
  key_id: KEY_ID,
  instance_id: INSTANCE,
  issued_at: NOW,
  server_time: NOW,
});
const claims: LeaseClaims = {
  keyId: KEY_ID,
  instanceId: INSTANCE,
  tier: 'free',
  maxAccounts: 3,
  issuedAt: lease.issued_at,
  expiresAt: lease.expires_at,
  serverTime: lease.server_time,
};

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let kid: string;
let keys: ReadonlyMap<string, JWK>;

beforeAll(async () => {
  // Throw-away keypairs made per run: no signing key is stored in the repo.
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  otherPrivateKey = (await generateKeyPair('EdDSA', { extractable: true })).privateKey;
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(jwk);
  keys = new Map([[kid, jwk]]);
});

async function sign(
  payload: unknown,
  header: Record<string, unknown> = {},
  key: CryptoKey = privateKey,
): Promise<string> {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new CompactSign(new TextEncoder().encode(body))
    .setProtectedHeader({ alg: 'EdDSA', typ: LEASE_JWS_TYP, kid, ...header })
    .sign(key);
}

const b64url = (value: unknown): string =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

const verify = (token: unknown) => verifyLeaseToken(token, EXPECTED, { publicKeys: keys });

describe('normalizeLicenseKey and computeKeyId', () => {
  it('derives key_id per the contract: first 16 chars of base64url(SHA-256(key))', () => {
    expect(computeKeyId(KEY)).toBe(KEY_ID);
  });

  it('strips whitespace from a wrapped key and returns it with its key_id', () => {
    const wrapped = `  ${KEY.slice(0, 20)}\r\n${KEY.slice(20)}\n`;
    expect(normalizeLicenseKey(wrapped)).toEqual({ ok: true, key: KEY, keyId: KEY_ID });
  });

  it('reports unset, empty and whitespace-only input as empty', () => {
    for (const raw of [undefined, null, '', ' \n\t ']) {
      expect(normalizeLicenseKey(raw)).toEqual({ ok: false, reason: 'empty' });
    }
  });

  it('refuses a missing prefix, an oversized key and non-strings as malformed_key', () => {
    const bad: unknown[] = [
      'A'.repeat(43),
      'MLK_abc',
      `mlk_${'a'.repeat(LICENSE_KEY_MAX_CHARS)}`,
      ' '.repeat(100_000),
      42,
      {},
      ['mlk_a'],
    ];
    for (const raw of bad) {
      expect(normalizeLicenseKey(raw)).toEqual({ ok: false, reason: 'malformed_key' });
    }
    expect(normalizeLicenseKey(`mlk_${'a'.repeat(LICENSE_KEY_MAX_CHARS - 4)}`).ok).toBe(true);
  });
});

describe('verifyLeaseToken: accepted', () => {
  it('returns an active lease with its claims', async () => {
    expect(await verify(await sign(active))).toEqual({
      ok: true,
      decision: { status: 'active', lease: claims },
    });
  });

  it('returns each signed revoked reason', async () => {
    for (const reason of ['revoked', 'unknown_key', 'bound_elsewhere']) {
      expect(await verify(await sign(revoked(reason)))).toEqual({
        ok: true,
        decision: {
          status: 'revoked',
          reason,
          keyId: KEY_ID,
          instanceId: INSTANCE,
          issuedAt: NOW,
          serverTime: NOW,
        },
      });
    }
  });
});

describe('verifyLeaseToken: refused', () => {
  it('refuses alg none, HS256 and a missing or different typ', async () => {
    const none = `${b64url({ alg: 'none', typ: LEASE_JWS_TYP, kid })}.${b64url(active)}.AAAA`;
    const hs = `${b64url({ alg: 'HS256', typ: LEASE_JWS_TYP, kid })}.${b64url(active)}.AAAA`;
    const noTyp = await new CompactSign(new TextEncoder().encode(JSON.stringify(active)))
      .setProtectedHeader({ alg: 'EdDSA', kid })
      .sign(privateKey);
    const otherTyp = await sign(active, { typ: 'magnet-license+jwt' });
    for (const token of [none, hs, noTyp, otherTyp]) {
      expect(await verify(token)).toEqual({ ok: false, reason: 'header' });
    }
  });

  it('refuses each forbidden header', async () => {
    const attacker = await generateKeyPair('EdDSA', { extractable: true });
    const embedded = await sign(
      active,
      { jwk: await exportJWK(attacker.publicKey) },
      attacker.privateKey,
    );
    expect(await verify(embedded)).toEqual({ ok: false, reason: 'header' });
    for (const extra of [
      { jku: 'https://evil.example/keys.json' },
      { x5u: 'https://evil.example/cert.pem' },
      { x5c: ['AAAA'] },
      { x5t: 'AAAA' },
      { 'x5t#S256': 'AAAA' },
    ]) {
      expect(await verify(await sign(active, extra))).toEqual({ ok: false, reason: 'header' });
    }
    // Hand-built: the signing library refuses these. The header check must stop them first.
    const payload = b64url(active);
    for (const extra of [
      { crit: ['exp'], exp: 1 },
      { b64: false, crit: ['b64'] },
    ]) {
      const token = `${b64url({ alg: 'EdDSA', typ: LEASE_JWS_TYP, kid, ...extra })}.${payload}.AAAA`;
      expect(await verify(token)).toEqual({ ok: false, reason: 'header' });
    }
  });

  it('refuses a missing, unknown or non-string kid', async () => {
    const noKid = await new CompactSign(new TextEncoder().encode(JSON.stringify(active)))
      .setProtectedHeader({ alg: 'EdDSA', typ: LEASE_JWS_TYP })
      .sign(privateKey);
    for (const token of [
      noKid,
      await sign(active, { kid: 'other' }),
      await sign(active, { kid: 7 }),
    ]) {
      expect(await verify(token)).toEqual({ ok: false, reason: 'unknown_kid' });
    }
  });

  it('refuses another signer and a payload edited to a higher max_accounts', async () => {
    expect(await verify(await sign(active, {}, otherPrivateKey))).toEqual({
      ok: false,
      reason: 'signature',
    });
    const [h, , s] = (await sign(active)).split('.');
    const forged = `${h}.${b64url({ ...active, lease: { ...lease, max_accounts: 50 } })}.${s}`;
    expect(await verify(forged)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses a signed payload of the wrong shape', async () => {
    const noTier: Record<string, unknown> = { ...lease };
    delete noTier.tier;
    const cases: unknown[] = [
      { ...active, lease: noTier },
      { ...active, lease: { ...lease, max_accounts: 0 } },
      { ...active, lease: { ...lease, max_accounts: '3' } },
      { ...active, lease: { ...lease, key_id: 'short' } },
      { ...active, lease: { ...lease, instance_id: 'not-a-uuid' } },
      { ...active, lease: { ...lease, extra: true } },
      { ...active, extra: true },
      { status: 'pending', lease },
      revoked('expired'),
      [],
      'null',
    ];
    for (const payload of cases) {
      expect(await verify(await sign(payload))).toEqual({ ok: false, reason: 'payload' });
    }
  });

  it('refuses text that is not a compact JWS, a non-JSON payload and non-strings', async () => {
    for (const token of ['', 'a.b', 'a.b.c.d', 'a.b.c!', 'x'.repeat(10_000), 42, null, {}]) {
      expect(await verify(token)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(await verify(await sign('not json'))).toEqual({ ok: false, reason: 'malformed' });
    await expect(verify('e30.e30.e30')).resolves.toMatchObject({ ok: false });
  });

  it('ignores a mismatched key_id or instance_id, active or revoked', async () => {
    const tokens = [
      await sign({ ...active, lease: { ...lease, key_id: 'AAAAAAAAAAAAAAAA' } }),
      await sign({ ...active, lease: { ...lease, instance_id: OTHER_INSTANCE } }),
      await sign({ ...revoked('revoked'), key_id: 'AAAAAAAAAAAAAAAA' }),
      await sign({ ...revoked('revoked'), instance_id: OTHER_INSTANCE }),
    ];
    for (const token of tokens) {
      expect(await verify(token)).toEqual({ ok: false, reason: 'mismatch' });
    }
  });
});

describe('checkLeaseTime', () => {
  it('is valid until expires_at, then expired', () => {
    expect(checkLeaseTime(claims, claims.expiresAt - 1, null)).toBe('valid');
    expect(checkLeaseTime(claims, claims.expiresAt, null)).toBe('expired');
  });

  it('is clock_rollback only when now is more than 5 minutes before last_server_time', () => {
    const last = NOW + 1000;
    expect(checkLeaseTime(claims, last - 300, last)).toBe('valid');
    expect(checkLeaseTime(claims, last - 301, last)).toBe('clock_rollback');
  });

  it('never judges the lease against its own server_time (a fast server clock is no rollback)', () => {
    const fast = { ...claims, serverTime: NOW + 600 };
    expect(checkLeaseTime(fast, NOW, null)).toBe('valid');
    expect(checkLeaseTime(fast, NOW, NOW - 100)).toBe('valid');
    expect(checkLeaseTime({ ...claims, serverTime: NOW + 86_400 }, NOW, null)).toBe('valid');
  });

  it('is still clock_rollback when now is behind the stored time, whatever the lease says', () => {
    const fast = { ...claims, serverTime: NOW + 600 };
    expect(checkLeaseTime(fast, NOW, NOW + 301)).toBe('clock_rollback');
    expect(checkLeaseTime(claims, NOW, NOW + 301)).toBe('clock_rollback');
  });
});

describe('computeLicenseStatus', () => {
  const key: NormalizedLicenseKey = { ok: true, key: KEY, keyId: KEY_ID };
  const base: LicenseStatusInput = {
    key,
    lease: claims,
    nowSeconds: NOW,
    lastServerTimeSeconds: NOW,
  };
  const status = (input: Partial<LicenseStatusInput>) =>
    computeLicenseStatus({ ...base, ...input });

  it('is unregistered with no key, or with a key and no lease', () => {
    expect(status({ key: { ok: false, reason: 'empty' } })).toEqual({ state: 'unregistered' });
    expect(status({ lease: null })).toEqual({ state: 'unregistered' });
  });

  it('is invalid with malformed_key for a malformed key, even with a lease', () => {
    expect(status({ key: { ok: false, reason: 'malformed_key' } })).toEqual({
      state: 'invalid',
      reason: 'malformed_key',
    });
  });

  it('is active with a lease in date, and expired with the lease after it', () => {
    expect(status({})).toEqual({ state: 'active', lease: claims });
    expect(status({ nowSeconds: claims.expiresAt })).toEqual({ state: 'expired', lease: claims });
  });

  it('is active for a fresh lease whose server_time is 10 minutes ahead and nothing stored', () => {
    const fast = { ...claims, serverTime: NOW + 600 };
    expect(status({ lease: fast, lastServerTimeSeconds: null })).toEqual({
      state: 'active',
      lease: fast,
    });
  });

  it('is invalid with clock_rollback when the clock went back more than 5 minutes', () => {
    expect(status({ lastServerTimeSeconds: NOW + 301 })).toEqual({
      state: 'invalid',
      reason: 'clock_rollback',
    });
    expect(status({ lastServerTimeSeconds: NOW + 300 }).state).toBe('active');
  });

  it('is revoked after a signed revoked answer, whatever lease is held', () => {
    expect(status({ rejection: 'revoked' })).toEqual({ state: 'revoked' });
    expect(status({ rejection: 'revoked', lease: null })).toEqual({ state: 'revoked' });
  });

  it('keeps a valid lease on unknown_key or bound_elsewhere, and exposes the reason without one', () => {
    for (const rejection of ['unknown_key', 'bound_elsewhere'] as const) {
      expect(status({ rejection }).state).toBe('active');
      expect(status({ rejection, lease: null })).toEqual({ state: 'invalid', reason: rejection });
      expect(status({ rejection, nowSeconds: claims.expiresAt })).toEqual({
        state: 'invalid',
        reason: rejection,
      });
    }
  });
});

describe('verifyStoredLease', () => {
  const stored = (
    token: unknown,
    overrides: Partial<Parameters<typeof verifyStoredLease>[1]> = {},
  ) =>
    verifyStoredLease(
      token,
      { ...EXPECTED, nowSeconds: NOW, lastServerTimeSeconds: NOW, ...overrides },
      { publicKeys: keys },
    );

  it('returns the lease of a good token', async () => {
    expect(await stored(await sign(active))).toEqual(claims);
  });

  it('returns nothing for a missing or tampered token', async () => {
    for (const token of [undefined, null, '']) expect(await stored(token)).toBeNull();
    const [h, , s] = (await sign(active)).split('.');
    const forged = `${h}.${b64url({ ...active, lease: { ...lease, max_accounts: 50 } })}.${s}`;
    expect(await stored(forged)).toBeNull();
  });

  it('returns nothing for an expired, wrong-instance, wrong-key or clock-rolled-back token', async () => {
    const token = await sign(active);
    expect(await stored(token, { nowSeconds: lease.expires_at })).toBeNull();
    expect(await stored(token, { instanceId: OTHER_INSTANCE })).toBeNull();
    expect(await stored(token, { keyId: 'AAAAAAAAAAAAAAAA' })).toBeNull();
    expect(await stored(token, { lastServerTimeSeconds: NOW + 301 })).toBeNull();
    expect(await stored(token, { lastServerTimeSeconds: NOW + 300 })).toEqual(claims);
  });

  it('returns nothing for a revoked answer and for a key outside the key map', async () => {
    expect(await stored(await sign(revoked('revoked')))).toBeNull();
    expect(await stored(await sign(active, {}, otherPrivateKey))).toBeNull();
  });
});

describe('embedded defaults', () => {
  // The deployed license server's public key. An empty map must fail this test.
  const EMBEDDED_KID = '2bz_mhuQTYGxQbgIrvAsBCc7pAFbm5wP-yvGdgZNlVg';

  it('holds exactly the license server key: a public Ed25519 JWK keyed by its RFC 7638 thumbprint', async () => {
    expect([...LICENSE_PUBLIC_KEYS.keys()]).toEqual([EMBEDDED_KID]);
    for (const [entryKid, jwk] of LICENSE_PUBLIC_KEYS) {
      expect(await calculateJwkThumbprint(jwk)).toBe(entryKid);
      expect(jwk.kty).toBe('OKP');
      expect(jwk.crv).toBe('Ed25519');
      expect(Object.keys(jwk).sort()).toEqual(['crv', 'kty', 'x']);
    }
  });

  it('refuses a token signed by a key not in the compiled-in map', async () => {
    expect(await verifyLeaseToken(await sign(active), EXPECTED)).toEqual({
      ok: false,
      reason: 'unknown_kid',
    });
  });
});
