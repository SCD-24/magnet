import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { SYSTEM_USER_ID, newUlid, requireUserId } from './admin-common.js';

describe('requireUserId', () => {
  it('accepts an ordinary ULID', () => {
    const id = newUlid();
    expect(requireUserId(id)).toBe(id);
  });

  it.each([
    ['the system id', SYSTEM_USER_ID],
    ['a non-ULID', 'nope'],
    ['empty', ''],
  ])('rejects %s with InvalidArgument', (_name, id) => {
    let err: unknown;
    try {
      requireUserId(id);
    } catch (e) {
      err = e;
    }
    const connectErr = ConnectError.from(err);
    expect(connectErr.code).toBe(Code.InvalidArgument);
    expect(connectErr.rawMessage).toBe('invalid user_id');
  });
});
