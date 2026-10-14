import { createLogger } from '@magnet/service-kit';
import pg from 'pg';

/** Per-statement timeout applied to every pooled connection, in milliseconds. */
export const STATEMENT_TIMEOUT_MS = 30_000;

const log = createLogger('db-pool', process.env['LOG_LEVEL'] ?? 'info');

/**
 * Create a pg pool with a statement timeout and a structured idle-client error listener.
 * @param url - Postgres connection string (never logged).
 * @returns the configured pool.
 */
export function createPool(url: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, statement_timeout: STATEMENT_TIMEOUT_MS });
  pool.on('error', (error: Error) => {
    log.error({ event: 'db.pool.error', err: error.message }, 'idle client error');
  });
  return pool;
}
