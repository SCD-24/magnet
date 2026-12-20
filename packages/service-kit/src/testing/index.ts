import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWK } from 'jose';

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
type KeyLike = KeyPair['publicKey'];

export interface EphemeralServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function listenEphemeral(server: Server): Promise<EphemeralServer> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
          else resolve();
        });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}

export interface SignOptions {
  issuer?: string;
  audience?: string;
  subject?: string;
  expiresIn?: string | number;
  issuedAt?: number;
  kid?: string;
}

export interface TestSigningKey {
  kid: string;
  alg: 'RS256';
  publicKey: KeyLike;
  privateKey: KeyLike;
  jwks: () => Promise<{ keys: JWK[] }>;
  sign: (claims?: Record<string, unknown>, opts?: SignOptions) => Promise<string>;
}

const KID = 'k1';
const SKEW_SECONDS = 100;
const MS_PER_SECOND = 1000;
let memo: Promise<TestSigningKey> | undefined;

export function testSigningKey(): Promise<TestSigningKey> {
  memo ??= (async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: KID, alg: 'RS256', use: 'sig' };
    return {
      kid: KID,
      alg: 'RS256' as const,
      publicKey,
      privateKey,
      jwks: () => Promise.resolve({ keys: [jwk] }),
      sign: (claims = {}, opts = {}) => {
        const jwt = new SignJWT(claims)
          .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? KID })
          .setIssuedAt(opts.issuedAt ?? Math.floor(Date.now() / MS_PER_SECOND) - SKEW_SECONDS)
          .setExpirationTime(opts.expiresIn ?? '1h');
        if (opts.issuer !== undefined) jwt.setIssuer(opts.issuer);
        if (opts.audience !== undefined) jwt.setAudience(opts.audience);
        if (opts.subject !== undefined) jwt.setSubject(opts.subject);
        return jwt.sign(privateKey);
      },
    };
  })();
  return memo;
}
