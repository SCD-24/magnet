import type pg from 'pg';

export interface PoolCall {
  sql: string;
  params: unknown[];
}

export interface FakePoolOptions {
  rows?: unknown[];
  handler?: (sql: string, params: unknown[]) => unknown;
}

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
