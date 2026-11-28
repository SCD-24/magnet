import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoringUserDirectory } from './admin-restore.js';
import { authenticate } from './route-auth.js';
import { stubVerifier } from './test-helpers.js';
import { createUserCache } from './user-cache.js';

type Ensure = Client<typeof UserDirectory>['ensureUser'];
const answer = (status: string) => ({ userId: 'u1', username: 'n', defaultAgentId: 'a', status });

const original = process.env.MAGNET_ADMIN_EMAILS;
beforeEach(() => {
  process.env.MAGNET_ADMIN_EMAILS = 'Boss@example.com';
});
afterEach(() => {
  if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = original;
});

/** A directory answering `statuses` in order, wrapped with a restore that counts its calls. */
function setup(statuses: string[]) {
  const ensureUser = vi.fn(() => Promise.resolve(answer(statuses.shift() ?? 'approved')));
  const dir = { ensureUser: ensureUser as unknown as Ensure } as Client<typeof UserDirectory>;
  const restore = vi.fn(() => Promise.resolve());
  return { ensureUser, restore, dir: restoringUserDirectory(dir, restore) };
}

const signIn = (email: string, emailVerified: boolean) => ({
  ...{ issuer: 'i', subject: 's', preferredUsername: 'p', email, emailVerified, cap: 1 },
});

describe('restoringUserDirectory', () => {
  it('re-applies the cap when a listed verified admin comes back suspended, then answers afresh', async () => {
    const t = setup(['suspended', 'approved']);
    expect((await t.dir.ensureUser(signIn('boss@example.com', true))).status).toBe('approved');
    expect(t.restore).toHaveBeenCalledTimes(1);
    expect(t.ensureUser).toHaveBeenCalledTimes(2);
    expect(t.restore.mock.invocationCallOrder[0]).toBeLessThan(
      t.ensureUser.mock.invocationCallOrder[1] ?? 0,
    );
  });

  it('answers suspended when the admin is still beyond the cap after the re-apply', async () => {
    const t = setup(['suspended', 'suspended']);
    expect((await t.dir.ensureUser(signIn('boss@example.com', true))).status).toBe('suspended');
    expect(t.restore).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an unlisted email', 'other@example.com', true, 'suspended'],
    ['an unverified listed email', 'boss@example.com', false, 'suspended'],
    ['an approved admin', 'boss@example.com', true, 'approved'],
    ['a pending admin', 'boss@example.com', true, 'pending'],
    ['a rejected admin', 'boss@example.com', true, 'rejected'],
  ])('does nothing for %s', async (_label, email, verified, status) => {
    const t = setup([status]);
    expect((await t.dir.ensureUser(signIn(email, verified))).status).toBe(status);
    expect(t.restore).not.toHaveBeenCalled();
    expect(t.ensureUser).toHaveBeenCalledTimes(1);
  });

  it('lets a restored admin through the REST gate on the same request, uncached', async () => {
    process.env.MAGNET_ADMIN_EMAILS = 'a@example.com';
    const t = setup(['suspended', 'approved', 'approved']);
    const cache = createUserCache();
    t.restore.mockImplementation(() => Promise.resolve(cache.clear()));
    const deps = { verifier: stubVerifier, userDirectory: t.dir, userCache: cache };
    const req = { headers: { authorization: 'Bearer good-a' } } as never;
    expect((await authenticate(deps, req)).userId).toBe('u1');
    await authenticate(deps, req);
    expect(t.ensureUser).toHaveBeenCalledTimes(3);
  });
});
