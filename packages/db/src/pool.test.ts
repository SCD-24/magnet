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
});
