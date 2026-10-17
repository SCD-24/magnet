import type pg from 'pg';
import { COLUMNS, toFile, type Row, type SharedFile } from './shared-files-core.js';
import { normalizeSharedPath } from './shared-path.js';
import { withUserContext } from './with-user-context.js';

/**
 * Read one file's metadata by path.
 * @param pool - database pool.
 * @param userId - tenant; another tenant's path is simply absent.
 * @param path - path to read (validated and NFC-normalised).
 * @returns the file, or null when absent.
 * @throws SharedPathError for a malformed `path`.
 */
export async function getSharedFile(
  pool: pg.Pool,
  userId: string,
  path: string,
): Promise<SharedFile | null> {
  const normalised = normalizeSharedPath(path);
  return withUserContext(pool, userId, async (client) => {
    const res = await client.query<Row>(
      `SELECT ${COLUMNS} FROM computer.shared_file WHERE user_id = $1 AND path = $2`,
      [userId, normalised],
    );
    const row = res.rows[0];
    return row ? toFile(row) : null;
  });
}

/**
 * Total bytes a tenant currently stores in the shared folder.
 * @param pool - database pool.
 * @param userId - tenant.
 * @returns the sum of `size_bytes` over the tenant's files (0 when none).
 */
export async function sharedFilesUsage(pool: pg.Pool, userId: string): Promise<number> {
  return withUserContext(pool, userId, async (client) => {
    const res = await client.query<{ used: string }>(
      'SELECT COALESCE(SUM(size_bytes), 0)::text AS used FROM computer.shared_file WHERE user_id = $1',
      [userId],
    );
    return Number(res.rows[0]?.used ?? 0);
  });
}
