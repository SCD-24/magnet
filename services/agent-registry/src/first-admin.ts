import type pg from 'pg';

/**
 * The local-mode first-administrator rule (migration 0327). `install.sh local` writes
 * MAGNET_FIRST_USER_ADMIN=1 into a NEW .env; a domain install never has it (and its verify step refuses it).
 * The rule is honoured only for an identity whose issuer is a loopback http URL, so a stray flag on an
 * install behind a public https issuer does nothing. The claim itself is taken once in the database
 * (registry.claim_first_admin) and is never freed.
 */

/** The only value that switches the rule on. */
const ENABLED = '1';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether the operator switched the first-user rule on (read per call, fail closed).
 * @param raw - MAGNET_FIRST_USER_ADMIN; defaults to the current environment value.
 * @returns true only for exactly `1`.
 */
export function firstUserAdminEnabled(
  raw: string | undefined = process.env.MAGNET_FIRST_USER_ADMIN,
): boolean {
  return raw === ENABLED;
}

/**
 * Whether an OIDC issuer is a plain-http loopback URL, which only a local-mode install uses.
 * @param issuer - the verified token issuer.
 * @returns true for http://localhost, http://127.0.0.1 or http://[::1] (any port and path).
 */
export function isLoopbackHttpIssuer(issuer: string): boolean {
  try {
    const url = new URL(issuer);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Try to take the first-admin claim for a user who has just signed in; true when this user holds it.
 * Never throws for "not the first account": that is a plain false. Does nothing (false) unless the rule is
 * switched on and the issuer is a loopback http one.
 * @param pool - pg pool.
 * @param userId - the signed-in user.
 * @param issuer - the verified token issuer.
 * @returns whether the user is the install's first administrator.
 */
export async function claimFirstAdmin(
  pool: pg.Pool,
  userId: string,
  issuer: string,
): Promise<boolean> {
  if (!firstUserAdminEnabled() || !isLoopbackHttpIssuer(issuer)) return false;
  const res = await pool.query<{ held: boolean | null }>(
    'SELECT registry.claim_first_admin($1) AS held',
    [userId],
  );
  return res.rows[0]?.held === true;
}

/**
 * Whether a user holds the first-admin claim while the rule is on (admin routes ask this for the actor).
 * @param pool - pg pool.
 * @param userId - the actor.
 * @returns true for the claim holder; false when the rule is off.
 */
export async function isFirstAdmin(pool: pg.Pool, userId: string): Promise<boolean> {
  if (!firstUserAdminEnabled()) return false;
  const res = await pool.query<{ held: boolean | null }>(
    'SELECT registry.is_first_admin($1) AS held',
    [userId],
  );
  return res.rows[0]?.held === true;
}
