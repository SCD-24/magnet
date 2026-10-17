import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTPayload } from 'jose';

/** Machine-readable reason an authentication attempt failed. */
export type AuthErrorReason = 'missing' | 'malformed' | 'invalid' | 'expired' | 'discovery';

/** Thrown when a bearer token cannot be authenticated. */
export class AuthError extends Error {
  constructor(
    public readonly reason: AuthErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Verified caller identity. */
export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  preferredUsername: string;
  acr?: string;
  authTime?: number;
  /** Token expiry as epoch seconds (`exp`); absent when the token carries none. */
  expiresAt?: number;
}

/** Options for {@link createBearerVerifier}. */
export interface BearerVerifierOptions {
  /** Expected `iss` claim of accepted tokens. */
  issuer: string;
  audience: string;
  /** Base URL used to fetch OIDC discovery when it differs from `issuer` (defaults to `issuer`). The `iss` claim is still checked against `issuer`. */
  discoveryUrl?: string;
}

/** Bearer token verifier. */
export interface BearerVerifier {
  verify(authorizationHeaderOrToken: string | undefined): Promise<VerifiedIdentity>;
}

type Jwks = ReturnType<typeof createRemoteJWKSet>;
const BEARER_PREFIX = /^Bearer\s+/i;
const JWT_PARTS = 3;

async function discover(issuer: string): Promise<Jwks> {
  try {
    const res = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`status ${res.status}`);
    const doc = (await res.json()) as { jwks_uri?: string };
    if (!doc.jwks_uri) throw new Error('no jwks_uri');
    return createRemoteJWKSet(new URL(doc.jwks_uri));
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
  };
  if (typeof p['acr'] === 'string') id.acr = p['acr'];
  if (typeof p['auth_time'] === 'number') id.authTime = p['auth_time'];
  if (typeof p.exp === 'number') id.expiresAt = p.exp;
  return id;
}

async function verifyToken(
  token: string,
  keys: Jwks,
  options: BearerVerifierOptions,
): Promise<VerifiedIdentity> {
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: options.issuer,
      audience: options.audience,
      requiredClaims: ['sub'],
    });
    return toIdentity(payload);
  } catch (err) {
    const expired = err instanceof errors.JWTExpired;
    throw new AuthError(expired ? 'expired' : 'invalid', 'token rejected');
  }
}

/**
 * Create a verifier that validates Keycloak-style OIDC access tokens.
 * Discovery is fetched lazily; failures are not cached.
 * @param options - expected issuer and audience.
 * @returns a verifier whose verify() throws AuthError on failure.
 */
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
