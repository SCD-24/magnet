import { createServer } from 'node:http';
import { decodeJwt } from 'jose';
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

const sign = async (opts: { iss?: string; aud?: string; exp?: string }): Promise<string> =>
  (await testSigningKey()).sign(
    { preferred_username: 'alice' },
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
