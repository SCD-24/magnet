import { describe, expect, it } from 'vitest';
import { createPool, STATEMENT_TIMEOUT_MS } from './pool.js';

describe('createPool', () => {
  it('applies the statement timeout and registers an error listener', async () => {
    const pool = createPool('postgres://u:p@localhost:5432/db');
    try {
      const options = (pool as unknown as { options: { statement_timeout: number } }).options;
      expect(options.statement_timeout).toBe(STATEMENT_TIMEOUT_MS);
      expect(pool.listenerCount('error')).toBe(1);
      expect(() => pool.emit('error', new Error('boom'))).not.toThrow();
    } finally {
      await pool.end();
    }
  });

  it('honors explicit max and PG_POOL_MAX override when valid', async () => {
    const prev = process.env['PG_POOL_MAX'];
    try {
      delete process.env['PG_POOL_MAX'];
      const p1 = createPool('postgres://u:p@localhost:5432/db', { max: 25 });
      expect((p1 as unknown as { options: { max?: number } }).options.max).toBe(25);
      await p1.end();

      process.env['PG_POOL_MAX'] = '40';
      const p2 = createPool('postgres://u:p@localhost:5432/db', { max: 25 });
      expect((p2 as unknown as { options: { max?: number } }).options.max).toBe(40);
      await p2.end();

      for (const bad of ['not-a-number', '1e2', '0', '-5', '999']) {
        process.env['PG_POOL_MAX'] = bad;
        const p3 = createPool('postgres://u:p@localhost:5432/db', { max: 20 });
        expect((p3 as unknown as { options: { max?: number } }).options.max).toBe(20);
        await p3.end();
      }

      delete process.env['PG_POOL_MAX'];
      const p4 = createPool('postgres://u:p@localhost:5432/db', { max: 0 });
      expect((p4 as unknown as { options: { max?: number } }).options.max).toBe(10);
      await p4.end();
    } finally {
      if (prev === undefined) delete process.env['PG_POOL_MAX'];
      else process.env['PG_POOL_MAX'] = prev;
    }
  });
});
