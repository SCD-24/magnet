import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTPayload } from 'jose';

export type AuthErrorReason = 'missing' | 'malformed' | 'invalid' | 'expired' | 'discovery';

export class AuthError extends Error {
  constructor(
    public readonly reason: AuthErrorReason,
    message: string,
    public readonly exp?: number,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  preferredUsername: string;
  acr?: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
  authTime?: number;
  expiresAt?: number;
}

export interface BearerVerifierOptions {
  issuer: string;
  audience: string;
  discoveryUrl?: string;
}

export interface BearerVerifier {
  verify(authorizationHeaderOrToken: string | undefined): Promise<VerifiedIdentity>;
}

type Jwks = ReturnType<typeof createRemoteJWKSet>;
const BEARER_PREFIX = /^Bearer\s+/i;
const JWT_PARTS = 3;
const ACCEPTED_ALGORITHMS = ['RS256', 'ES256', 'ES384', 'RS384'];
const CLOCK_TOLERANCE_SECONDS = 5;
const DISCOVERY_TIMEOUT_MS = 10_000;

async function discover(issuer: string): Promise<Jwks> {
  try {
    const res = await fetch(`${issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const doc = (await res.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) throw new Error('no jwks_uri');
    return createRemoteJWKSet(new URL(doc.jwks_uri), { timeoutDuration: DISCOVERY_TIMEOUT_MS });
  } catch (err) {
    throw new AuthError('discovery', `OIDC discovery failed: ${(err as Error).message}`);
  }
}

function extractToken(input: string | undefined): string {
  const token = (input ?? '').replace(BEARER_PREFIX, '').trim();
  if (!token) throw new AuthError('missing', 'missing bearer token');
  if (token.split('.').length !== JWT_PARTS) throw new AuthError('malformed', 'malformed token');
  return token;
}

function toIdentity(p: JWTPayload): VerifiedIdentity {
  const id: VerifiedIdentity = {
    issuer: String(p.iss),
    subject: String(p.sub),
    preferredUsername: String(p['preferred_username'] ?? ''),
    emailVerified: p['email_verified'] === true,
  };
  if (typeof p['email'] === 'string') id.email = p['email'];
  if (typeof p['name'] === 'string') id.name = p['name'];
  if (typeof p['acr'] === 'string') id.acr = p['acr'];
  if (typeof p['auth_time'] === 'number') id.authTime = p['auth_time'];
  if (typeof p.exp === 'number') id.expiresAt = p.exp;
  return id;
}

function reasonFor(err: unknown): AuthErrorReason {
  if (err instanceof errors.JWTExpired) return 'expired';
  if (!(err instanceof errors.JOSEError)) return 'discovery';
  const jwksDown = err instanceof errors.JWKSTimeout || err instanceof errors.JWKSInvalid;
  return jwksDown || err.code === 'ERR_JOSE_GENERIC' ? 'discovery' : 'invalid';
}

async function verifyToken(
  token: string,
  keys: Jwks,
  options: BearerVerifierOptions,
): Promise<VerifiedIdentity> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      issuer: options.issuer,
      audience: options.audience,
      algorithms: ACCEPTED_ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['sub', 'exp'],
    }));
  } catch (err) {
    const exp = err instanceof errors.JWTExpired ? err.payload.exp : undefined;
    throw new AuthError(reasonFor(err), 'token rejected', exp);
  }
  if (payload.sub === '') throw new AuthError('invalid', 'token rejected');
  return toIdentity(payload);
}

export function createBearerVerifier(options: BearerVerifierOptions): BearerVerifier {
  let jwks: Promise<Jwks> | undefined;
  const getJwks = (): Promise<Jwks> => {
    jwks ??= discover(options.discoveryUrl ?? options.issuer).catch((err: unknown) => {
      jwks = undefined;
      throw err;
    });
    return jwks;
  };
  return {
    async verify(input) {
      const token = extractToken(input);
      return verifyToken(token, await getJwks(), options);
    },
  };
}
