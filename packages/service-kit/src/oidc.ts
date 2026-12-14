import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { JWTPayload } from 'jose';

/** Machine-readable reason an authentication attempt failed. */
export type AuthErrorReason = 'missing' | 'malformed' | 'invalid' | 'expired' | 'discovery';

/** Thrown when a bearer token cannot be authenticated. */
export class AuthError extends Error {
  constructor(
    public readonly reason: AuthErrorReason,
    message: string,
    /** Token `exp` as epoch seconds; set only for `expired`. */
    public readonly exp?: number,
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
  /** `email` claim, when present. */
  email?: string;
  /** True only when the `email_verified` claim is strictly boolean true. */
  emailVerified: boolean;
  name?: string;
  authTime?: number;
  /** Token expiry as epoch seconds (`exp`); the verifier requires it, so it is always set. */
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
/**
 * Signature algorithms accepted for user tokens, as the Guard's verifier accepts them
 * (services/policy-guard/src/oidc.rs ACCEPTED_ALGS). Keycloak signs with RS256 by default.
 * ES384 and RS384 are accepted so the realm keys can move to a P-384 or SHA-384 key (PQC-6a) without
 * downtime; nothing signs with them yet. Never add `none` or an HMAC algorithm here.
 */
const ACCEPTED_ALGORITHMS = ['RS256', 'ES256', 'ES384', 'RS384'];
/** Allowed clock skew when checking `exp`, seconds (the Guard's CLOCK_LEEWAY_SECS). */
const CLOCK_TOLERANCE_SECONDS = 5;
/** Maximum wait for OIDC discovery or JWKS fetch before failing closed. */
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

/** Maps a jose verification failure to the AuthError reason it surfaces as. JWKS fetch or parse failures are `discovery`, not a bad token. */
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
