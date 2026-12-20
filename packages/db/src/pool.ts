import { createLogger } from '@magnet/service-kit';
import pg from 'pg';

export const STATEMENT_TIMEOUT_MS = 30_000;

const log = createLogger('db-pool', process.env['LOG_LEVEL'] ?? 'info');

export function createPool(url: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, statement_timeout: STATEMENT_TIMEOUT_MS });
  pool.on('error', (error: Error) => {
    log.error({ event: 'db.pool.error', err: error.message }, 'idle client error');
  });
  return pool;
}
