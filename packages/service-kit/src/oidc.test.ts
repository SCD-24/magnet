import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthError, createBearerVerifier } from './oidc.js';

const AUD = 'magnet-api';
let server: Server;
let issuer: string;
let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('openid-configuration')) {
      res.end(JSON.stringify({ jwks_uri: `${issuer}/certs` }));
    } else {
      res.end(JSON.stringify({ keys: [jwk] }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const sign = (opts: { iss?: string; aud?: string; exp?: string }): Promise<string> =>
  new SignJWT({ preferred_username: 'alice' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? issuer)
    .setAudience(opts.aud ?? AUD)
    .setSubject('user-1')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 100)
    .setExpirationTime(opts.exp ?? '5m')
    .sign(privateKey);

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
});
