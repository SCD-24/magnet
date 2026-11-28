import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_RECHECK_MS, AccountWatch } from './account-watch.js';
import type { TokenIdentity } from './stream-auth.js';

const identity = (subject: string): TokenIdentity => ({
  issuer: 'https://issuer',
  subject,
  preferredUsername: subject,
  email: `${subject}@example.com`,
  emailVerified: true,
});

let status: Record<string, string | Error>;
const ensureUser = vi.fn((req: { subject: string }) => {
  const s = status[req.subject] ?? 'approved';
  return s instanceof Error
    ? Promise.reject(s)
    : Promise.resolve({ userId: req.subject, status: s });
});
const directory = { ensureUser } as unknown as Client<typeof UserDirectory>;
let watch: AccountWatch;

beforeEach(() => {
  vi.useFakeTimers();
  status = {};
  ensureUser.mockClear();
  const logger = createLogger('test', 'silent');
  watch = new AccountWatch({ userDirectory: directory, logger }, 'test.recheck');
});

afterEach(() => {
  watch.stop();
  vi.useRealTimers();
});

describe('AccountWatch', () => {
  it('closes every socket of a suspended user with the gate code, once per user', async () => {
    const [a1, a2, b] = [vi.fn(), vi.fn(), vi.fn()];
    watch.watch('a', identity('a'), a1);
    watch.watch('a', identity('a'), a2);
    watch.watch('b', identity('b'), b);
    status.a = 'suspended';
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(ensureUser).toHaveBeenCalledTimes(2);
    expect(a1).toHaveBeenCalledWith('account_suspended');
    expect(a2).toHaveBeenCalledWith('account_suspended');
    expect(b).not.toHaveBeenCalled();
  });

  it('keeps sockets open on a lookup error and closes them on the next definite answer', async () => {
    const close = vi.fn();
    watch.watch('a', identity('a'), close);
    status.a = new Error('registry down');
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(close).not.toHaveBeenCalled();
    status.a = 'pending';
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(close).toHaveBeenCalledWith('account_pending');
  });

  it('stops checking a user once their last socket is unwatched', async () => {
    const unwatch = watch.watch('a', identity('a'), vi.fn());
    unwatch();
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(ensureUser).not.toHaveBeenCalled();
  });

  it('stop clears the timer', async () => {
    watch.watch('a', identity('a'), vi.fn());
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(ACCOUNT_RECHECK_MS);
    expect(ensureUser).not.toHaveBeenCalled();
  });
});
