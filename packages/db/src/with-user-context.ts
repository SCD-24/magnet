import type pg from 'pg';

/** Crockford base32 ULID; the first char is 0-7 because a ULID is 128 bits. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Run `fn` in a transaction with `app.user_id` set (transaction-local) so
 * row-level security applies. Commits on success, rolls back and rethrows on
 * error; the client is always released.
 * @param pool - connection pool.
 * @param userId - tenant ULID; anything else throws before connecting.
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
