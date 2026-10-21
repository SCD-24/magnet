import { describe, expect, it } from 'vitest';
import { fakePool } from './index.js';

describe('fakePool', () => {
  it('records calls from pool and client, and answers from handler or rows', async () => {
    const { pool, calls } = fakePool({
      rows: [{ n: 1 }],
      handler: (sql) => (sql === 'boom' ? new Error('bad') : sql === 'none' ? [] : undefined),
    });
    const client = await pool.connect();
    await expect(client.query('SELECT 1', [7])).resolves.toEqual({ rows: [{ n: 1 }], rowCount: 1 });
    await expect(client.query('none')).resolves.toEqual({ rows: [], rowCount: 0 });
    await expect(client.query('boom')).rejects.toThrow('bad');
    client.release();
    await pool.query('SELECT 2');
    expect(calls).toEqual([
      { sql: 'SELECT 1', params: [7] },
      { sql: 'none', params: [] },
      { sql: 'boom', params: [] },
      { sql: 'SELECT 2', params: [] },
    ]);
  });
});
