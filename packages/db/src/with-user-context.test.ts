import * as contracts from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  SYSTEM_USER_ID,
  isSystemUserId,
  isUserUlid,
  withSystemContext,
  withUserContext,
} from './index.js';

const USER = '01HZX3K9M2Q4R5S6T7V8W9XYZ0';

// Local fake: asserts `query` called with exactly ('COMMIT') (no params array), which the shared fake can't match.
function fakePool() {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const release = vi.fn();
  const connect = vi.fn().mockResolvedValue({ query, release });
  return { pool: { connect } as unknown as pg.Pool, connect, query, release };
}

describe('withUserContext / withSystemContext', () => {
  it('Q4: withUserContext refuses the system id without connecting', async () => {
    const { pool, connect } = fakePool();
    const fn = vi.fn();
    await expect(withUserContext(pool, SYSTEM_USER_ID, fn)).rejects.toThrow(/reserved/);
    expect(connect).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs a normal ULID and sets app.user_id to it', async () => {
    const { pool, query, release } = fakePool();
    const fn = vi.fn().mockResolvedValue('ok');
    await expect(withUserContext(pool, USER, fn)).resolves.toBe('ok');
    expect(query).toHaveBeenCalledWith("SELECT set_config('app.user_id', $1, true)", [USER]);
    expect(query).toHaveBeenCalledWith('COMMIT');
    expect(release).toHaveBeenCalled();
  });

  it('withSystemContext sets app.user_id to the system id', async () => {
    const { pool, query } = fakePool();
    const fn = vi.fn().mockResolvedValue(7);
    await expect(withSystemContext(pool, fn)).resolves.toBe(7);
    expect(query).toHaveBeenCalledWith("SELECT set_config('app.user_id', $1, true)", [
      SYSTEM_USER_ID,
    ]);
  });

  it('still rejects a malformed id', async () => {
    const { pool, connect } = fakePool();
    await expect(withUserContext(pool, 'nope', vi.fn())).rejects.toThrow(/ULID/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('isSystemUserId matches only the system id', () => {
    expect(isSystemUserId(SYSTEM_USER_ID)).toBe(true);
    expect(isSystemUserId(USER)).toBe(false);
  });

  it('SYSTEM_USER_ID and isUserUlid are the runtime-contracts ones', () => {
    expect(SYSTEM_USER_ID).toBe(contracts.SYSTEM_USER_ID);
    expect(isUserUlid).toBe(contracts.isUserUlid);
    expect(isUserUlid(SYSTEM_USER_ID)).toBe(false);
  });
});
