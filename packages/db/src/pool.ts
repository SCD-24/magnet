import { createLogger } from '@magnet/service-kit';
import pg from 'pg';

export const STATEMENT_TIMEOUT_MS = 30_000;
const MAX_POOL_CAP = 200;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

export interface PoolOptions {
  max?: number;
}

const log = createLogger('db-pool', process.env['LOG_LEVEL'] ?? 'info');

function validPoolMax(n: number | undefined): number | undefined {
  return n !== undefined && Number.isInteger(n) && n > 0 && n <= MAX_POOL_CAP ? n : undefined;
}

function envPoolMax(): number | undefined {
  const raw = process.env['PG_POOL_MAX'];
  if (raw === undefined || raw === '') return undefined;
  const parsed = POSITIVE_INT_RE.test(raw) ? validPoolMax(Number(raw)) : undefined;
  if (parsed === undefined) {
    log.warn({ event: 'db.pool.invalid_max', value: raw }, 'ignoring invalid PG_POOL_MAX');
  }
  return parsed;
}

export function createPool(url: string, options?: PoolOptions): pg.Pool {
  const max = envPoolMax() ?? validPoolMax(options?.max);
  const pool = new pg.Pool({
    connectionString: url,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    ...(max === undefined ? {} : { max }),
  });
  pool.on('error', (error: Error) => {
    log.error({ event: 'db.pool.error', err: error.message }, 'idle client error');
  });
  return pool;
}
