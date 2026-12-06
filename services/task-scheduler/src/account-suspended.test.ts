import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { accountSuspended, skipIfSuspended } from './account-suspended.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';

/** A client whose account-status lookup answers `rows`, or fails with `error`. */
function client(rows: { status: string }[], error?: Error) {
  const query = vi
    .fn()
    .mockImplementation(() => (error ? Promise.reject(error) : Promise.resolve({ rows })));
  return { c: { query } as unknown as pg.PoolClient, query };
}

describe('accountSuspended (the scheduler gate)', () => {
  it.each([
    ['approved', false],
    ['pending', false],
    ['rejected', false],
    ['suspended', true],
    ['erasure_pending', true],
    ['some_future_status', true],
    ['', true],
  ])('status %j: blocked = %s', async (status, blocked) => {
    const { c, query } = client([{ status }]);
    expect(await accountSuspended(c, USER)).toBe(blocked);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('registry.get_account_status'), [
      USER,
    ]);
  });

  it('an empty answer is blocked, never approved', async () => {
    expect(await accountSuspended(client([]).c, USER)).toBe(true);
  });

  it('a lookup error propagates, so the caller rolls back and retries', async () => {
    const { c } = client([], new Error('lookup down'));
    await expect(accountSuspended(c, USER)).rejects.toThrow('lookup down');
    await expect(skipIfSuspended(c, { userId: USER, triggerId: 'T' })).rejects.toThrow(
      'lookup down',
    );
  });
});

describe('skipIfSuspended', () => {
  it('drops the fire and records an event fire for an erasure-pending account', async () => {
    const { c, query } = client([{ status: 'erasure_pending' }]);
    expect(await skipIfSuspended(c, { userId: USER, triggerId: 'T', matchedEventId: 'E' })).toBe(
      true,
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toContain('scheduling.suspended_skip');
    expect(query.mock.calls[1]?.[1]).toEqual(['T', 'E', USER]);
  });

  it('records nothing for a schedule fire, and lets an approved account through', async () => {
    const blocked = client([{ status: 'erasure_pending' }]);
    expect(await skipIfSuspended(blocked.c, { userId: USER, triggerId: 'T' })).toBe(true);
    expect(blocked.query).toHaveBeenCalledTimes(1);
    const open = client([{ status: 'approved' }]);
    expect(
      await skipIfSuspended(open.c, { userId: USER, triggerId: 'T', matchedEventId: 'E' }),
    ).toBe(false);
    expect(open.query).toHaveBeenCalledTimes(1);
  });
});
