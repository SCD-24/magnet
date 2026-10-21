import type pg from 'pg';

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Reserved all-zero id for the server-side catalogue context (rows with no
 * owning user, e.g. first-party tools). It is NEVER a real user: no request or
 * token may ever produce it. `withUserContext` refuses it; the only way into
 * this context is `withSystemContext`.
 */
export const SYSTEM_USER_ID = '00000000000000000000000000';

/** True when `id` is the reserved system user id. */
export function isSystemUserId(id: string): boolean {
  return id === SYSTEM_USER_ID;
}

async function runInContext<T>(
  pool: pg.Pool,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // A failed ROLLBACK (e.g. dead connection) must not mask the original error.
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Run `fn` in a transaction with `app.user_id` set (transaction-local) so
 * row-level security applies. Commits on success, rolls back and rethrows on
 * error; the client is always released.
 * @param pool - connection pool.
 * @param userId - tenant ULID; anything else (including the reserved system
 *   id) throws before connecting.
 * @param fn - work to run on the scoped client.
 */
export async function withUserContext<T>(
  pool: pg.Pool,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!ULID.test(userId)) {
    throw new Error('withUserContext: userId must be a ULID');
  }
  if (userId === SYSTEM_USER_ID) {
    throw new Error('withUserContext: the system user id is reserved');
  }
  return runInContext(pool, userId, fn);
}

/**
 * Run `fn` in the server-side catalogue context (`app.user_id` = the system
 * id). The only way into the exempt context; never call it with anything
 * derived from a request.
 * @param pool - connection pool.
 * @param fn - work to run on the scoped client.
 */
export function withSystemContext<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return runInContext(pool, SYSTEM_USER_ID, fn);
}
