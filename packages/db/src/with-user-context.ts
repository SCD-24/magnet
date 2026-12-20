import { SYSTEM_USER_ID } from '@magnet/runtime-contracts';
import type pg from 'pg';

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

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
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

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

export function withSystemContext<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return runInContext(pool, SYSTEM_USER_ID, fn);
}
