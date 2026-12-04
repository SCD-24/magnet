import { createServer } from 'node:http';
import { SignJWT, UnsecuredJWT, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthError, createBearerVerifier } from './oidc.js';
import { listenEphemeral, testSigningKey } from './testing/index.js';

const AUD = 'magnet-api';
let stopServer: () => Promise<void>;
let issuer: string;

beforeAll(async () => {
  const jwks = await (await testSigningKey()).jwks();
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('openid-configuration')) {
      res.end(JSON.stringify({ jwks_uri: `${issuer}/certs` }));
    } else {
      res.end(JSON.stringify(jwks));
    }
  });
  const listening = await listenEphemeral(server);
  issuer = listening.url;
  stopServer = listening.close;
});

afterAll(() => stopServer());

const sign = async (opts: {
  iss?: string;
  aud?: string;
  exp?: string;
  claims?: Record<string, unknown>;
}): Promise<string> =>
  (await testSigningKey()).sign(
    { preferred_username: 'alice', ...opts.claims },
    {
      issuer: opts.iss ?? issuer,
      audience: opts.aud ?? AUD,
      subject: 'user-1',
      expiresIn: opts.exp ?? '5m',
    },
  );

const reasonOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof AuthError ? e.reason : 'other'),
  );

describe('createBearerVerifier', () => {
  it('accepts a valid token with or without Bearer prefix', async () => {
    const v = createBearerVerifier({ issuer, audience: AUD });
    const t = await sign({});
    const id = await v.verify(`Bearer ${t}`);
    expect(id).toMatchObject({ issuer, subject: 'user-1', preferredUsername: 'alice' });
    expect((await v.verify(t)).subject).toBe('user-1');
  });

  it('parses email, name and strictly-boolean email_verified', async () => {
    const v = createBearerVerifier({ issuer, audience: AUD });
    const ok = await v.verify(
      await sign({ claims: { email: 'a@x.io', email_verified: true, name: 'Alice' } }),
    );
    expect(ok).toMatchObject({ email: 'a@x.io', emailVerified: true, name: 'Alice' });
    const no = await v.verify(await sign({ claims: { email: 'a@x.io', email_verified: false } }));
    expect(no.emailVerified).toBe(false);
    const missing = await v.verify(await sign({}));
    expect(missing.emailVerified).toBe(false);
    expect(missing.email).toBeUndefined();
    const str = await v.verify(await sign({ claims: { email_verified: 'true' } }));
    expect(str.emailVerified).toBe(false);
  });

  it('discovers via discoveryUrl while checking iss against issuer', async () => {
    const pub = 'http://keycloak.example/realms/magnet';
    const v = createBearerVerifier({ issuer: pub, discoveryUrl: issuer, audience: AUD });
    expect((await v.verify(await sign({ iss: pub }))).subject).toBe('user-1');
  });

  it('rejects a token whose iss is the discovery URL rather than the issuer', async () => {
    const pub = 'http://keycloak.example/realms/magnet';
    const v = createBearerVerifier({ issuer: pub, discoveryUrl: issuer, audience: AUD });
    expect(await reasonOf(v.verify(await sign({ iss: issuer })))).toBe('invalid');
  });

  it('rejects expired, wrong audience, wrong issuer, missing, malformed', async () => {
    const v = createBearerVerifier({ issuer, audience: AUD });
    expect(await reasonOf(v.verify(await sign({ exp: '-10s' })))).toBe('expired');
    expect(await reasonOf(v.verify(await sign({ aud: 'other' })))).toBe('invalid');
    expect(await reasonOf(v.verify(await sign({ iss: 'http://evil' })))).toBe('invalid');
    expect(await reasonOf(v.verify(undefined))).toBe('missing');
    expect(await reasonOf(v.verify('Bearer nope'))).toBe('malformed');
  });

  it('rejects a token without exp or with an empty sub, and accepts small clock skew', async () => {
    const v = createBearerVerifier({ issuer, audience: AUD });
    const { kid, privateKey } = await testSigningKey();
    const noExp = await new SignJWT({ preferred_username: 'alice' })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(AUD)
      .setSubject('user-1')
      .sign(privateKey);
    expect(await reasonOf(v.verify(noExp))).toBe('invalid');
    const emptySub = await (
      await testSigningKey()
    ).sign({}, { issuer, audience: AUD, subject: '' });
    expect(await reasonOf(v.verify(emptySub))).toBe('invalid');
    expect(await reasonOf(v.verify(await sign({ exp: '-2s' })))).toBe('ok');
  });

  /**
   * Verifies a token made by `makeToken` against a JWKS holding `jwk`, served by a throwaway issuer.
   * The key carries no `alg`, so only the verifier's algorithm list can refuse the token.
   */
  const verifyAgainst = async (
    jwk: Record<string, unknown>,
    makeToken: (url: string) => Promise<string>,
  ): Promise<unknown> => {
    let url = '';
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      const doc = req.url?.endsWith('openid-configuration')
        ? { jwks_uri: `${url}/certs` }
        : { keys: [{ ...jwk, use: 'sig' }] };
      res.end(JSON.stringify(doc));
    });
    const listening = await listenEphemeral(server);
    url = listening.url;
    try {
      const v = createBearerVerifier({ issuer: url, audience: AUD });
      return await reasonOf(v.verify(await makeToken(url)));
    } finally {
      await listening.close();
    }
  };

  const signWith =
    (alg: string, kid: string, privateKey: Parameters<SignJWT['sign']>[0]) =>
    (url: string): Promise<string> =>
      new SignJWT({})
        .setProtectedHeader({ alg, kid })
        .setIssuer(url)
        .setAudience(AUD)
        .setSubject('user-1')
        .setExpirationTime('5m')
        .sign(privateKey);

  it.each(['ES384', 'RS384'])(
    'accepts a %s token signed with a key from the JWKS (PQC-6a)',
    async (alg) => {
      const { publicKey, privateKey } = await generateKeyPair(alg);
      const jwk = { ...(await exportJWK(publicKey)), kid: 'k384' };
      expect(await verifyAgainst(jwk, signWith(alg, 'k384', privateKey))).toBe('ok');
    },
  );

  it.each(['ES384', 'RS384'])('still checks the signature of a %s token', async (alg) => {
    const trusted = await generateKeyPair(alg);
    const attacker = await generateKeyPair(alg);
    const jwk = { ...(await exportJWK(trusted.publicKey)), kid: 'k384' };
    expect(await verifyAgainst(jwk, signWith(alg, 'k384', attacker.privateKey))).toBe('invalid');
  });

  it.each(['PS256', 'PS384', 'ES512', 'RS512'])(
    'rejects a token signed with an algorithm the Guard does not accept (%s)',
    async (alg) => {
      const { publicKey, privateKey } = await generateKeyPair(alg);
      const jwk = { ...(await exportJWK(publicKey)), kid: 'ps' };
      expect(await verifyAgainst(jwk, signWith(alg, 'ps', privateKey))).toBe('invalid');
    },
  );

  it('rejects HS256, even when the JWKS holds a symmetric key for the kid', async () => {
    const secret = new TextEncoder().encode('0123456789abcdef0123456789abcdef');
    const jwk = { kty: 'oct', kid: 'hs', k: Buffer.from(secret).toString('base64url') };
    expect(await verifyAgainst(jwk, signWith('HS256', 'hs', secret))).toBe('invalid');
  });

  it('rejects an unsecured token with alg none', async () => {
    const { publicKey } = await generateKeyPair('ES384');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k384' };
    const unsecured = (url: string): Promise<string> =>
      Promise.resolve(
        new UnsecuredJWT({})
          .setIssuer(url)
          .setAudience(AUD)
          .setSubject('user-1')
          .setExpirationTime('5m')
          .encode(),
      );
    expect(await verifyAgainst(jwk, unsecured)).toBe('invalid');
  });

  it('carries the token exp on an expired AuthError', async () => {
    const v = createBearerVerifier({ issuer, audience: AUD });
    const t = await sign({ exp: '-10s' });
    const err = await v.verify(t).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).exp).toBe(decodeJwt(t).exp);
  });

  it('maps a JWKS endpoint returning 500 to discovery, not invalid', async () => {
    let brokenUrl = '';
    const broken = createServer((req, res) => {
      if (req.url?.endsWith('openid-configuration')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ jwks_uri: `${brokenUrl}/certs` }));
      } else {
        res.statusCode = 500;
        res.end();
      }
    });
    const listening = await listenEphemeral(broken);
    brokenUrl = listening.url;
    try {
      const v = createBearerVerifier({ issuer: brokenUrl, audience: AUD });
      expect(await reasonOf(v.verify(await sign({ iss: brokenUrl })))).toBe('discovery');
    } finally {
      await listening.close();
    }
  });
});
