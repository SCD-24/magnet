import type pg from 'pg';

/** One recorded `query` call. */
export interface PoolCall {
  sql: string;
  params: unknown[];
}

export interface FakePoolOptions {
  /** Rows every query returns when no `handler` is given (or the handler returns `undefined`). */
  rows?: unknown[];
  /**
   * Answers each query. Return an array to use as the rows, an `Error` to make the query reject,
   * or `undefined` to fall back to `rows`.
   */
  handler?: (sql: string, params: unknown[]) => unknown;
}

/**
 * An in-memory stand-in for `pg.Pool` for unit tests. `pool.query` and the client from
 * `pool.connect()` (`query` + `release`) share one handler and record every call in `calls`.
 * Results look like `{ rows, rowCount }`.
 */
export function fakePool(opts: FakePoolOptions = {}): { pool: pg.Pool; calls: PoolCall[] } {
  const calls: PoolCall[] = [];
  const query = (sql: string, params: unknown[] = []): Promise<unknown> => {
    calls.push({ sql, params });
    const out = opts.handler?.(sql, params);
    if (out instanceof Error) return Promise.reject(out);
    const rows = Array.isArray(out) ? (out as unknown[]) : (opts.rows ?? []);
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  const client = { query, release: (): void => undefined };
  const pool = { query, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, calls };
}
