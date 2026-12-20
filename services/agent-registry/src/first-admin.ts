import type pg from 'pg';

const ENABLED = '1';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function firstUserAdminEnabled(
  raw: string | undefined = process.env.MAGNET_FIRST_USER_ADMIN,
): boolean {
  return raw === ENABLED;
}

export function isLoopbackHttpIssuer(issuer: string): boolean {
  try {
    const url = new URL(issuer);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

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

export async function isFirstAdmin(pool: pg.Pool, userId: string): Promise<boolean> {
  if (!firstUserAdminEnabled()) return false;
  const res = await pool.query<{ held: boolean | null }>(
    'SELECT registry.is_first_admin($1) AS held',
    [userId],
  );
  return res.rows[0]?.held === true;
}
