import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { withUserContext } from './with-user-context.js';

describe('withUserContext (static)', () => {
  it('rejects non-ULID before connecting', async () => {
    const pool = { connect: () => Promise.reject(new Error('no connect')) } as unknown as pg.Pool;
    await expect(withUserContext(pool, 'nope', async () => 1)).rejects.toThrow(/ULID/);
    // 26 chars but over 128 bits: first char must be 0-7.
    await expect(withUserContext(pool, '8'.repeat(26), async () => 1)).rejects.toThrow(/ULID/);
  });
});
