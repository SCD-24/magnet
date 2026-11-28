import type { IncomingMessage } from 'node:http';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, UserDirectory } from '@magnet/guard-proto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccountCapResolver } from './account-cap.js';
import { AccountGateError } from './account-gate.js';
import { authenticate } from './route-auth.js';
import { stubVerifier } from './test-helpers.js';
import {
  USER_CACHE_TTL_MS,
  createUserCache,
  identityKey,
  invalidatingAgentAdmin,
} from './user-cache.js';
import type { EnsuredUser } from './user-cache.js';

const USER = '01J0000000000000000000000A';
const AGENT_1 = '01J0000000000000000000000B';
const AGENT_2 = '01J0000000000000000000000C';
const KEY = identityKey('https://issuer', 'a');

/** An EnsureUser answer as the registry builds it. */
function ensured(over: Partial<EnsuredUser> = {}): EnsuredUser {
  return {
    ...{ userId: USER, username: 'u-a', defaultAgentId: AGENT_1, created: false },
    status: 'approved',
    ...over,
  } as EnsuredUser;
}

/** A cache on a hand-driven clock. */
function clocked(maxEntries?: number) {
  let t = 0;
  const cache = createUserCache({ now: () => t, maxEntries });
  return { cache, advance: (ms: number) => (t += ms) };
}

describe('createUserCache', () => {
  it('makes one EnsureUser call for a burst, concurrent or sequential', async () => {
    const { cache } = clocked();
    const load = vi.fn(() => Promise.resolve(ensured()));
    await Promise.all([cache.get(KEY, load), cache.get(KEY, load), cache.get(KEY, load)]);
    await cache.get(KEY, load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('calls again once the TTL has passed', async () => {
    const { cache, advance } = clocked();
    const load = vi.fn(() => Promise.resolve(ensured()));
    await cache.get(KEY, load);
    advance(USER_CACHE_TTL_MS - 1);
    await cache.get(KEY, load);
    expect(load).toHaveBeenCalledTimes(1);
    advance(1);
    await cache.get(KEY, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never shares an entry between identities', async () => {
    const { cache } = clocked();
    const other = ensured({ userId: '01J0000000000000000000000D' });
    await cache.get(KEY, () => Promise.resolve(ensured()));
    const got = await cache.get(identityKey('https://issuer', 'b'), () => Promise.resolve(other));
    expect(got.userId).toBe(other.userId);
    expect(identityKey('a|b', 'c')).not.toBe(identityKey('a', 'b|c'));
  });

  it('never caches a failure, and a failed shared call does not poison the next request', async () => {
    const { cache } = clocked();
    const fail = vi.fn(() => Promise.reject(new Error('registry down')));
    const both = [cache.get(KEY, fail), cache.get(KEY, fail)];
    await expect(Promise.all(both)).rejects.toThrow('registry down');
    expect(fail).toHaveBeenCalledTimes(1);
    await expect(cache.get(KEY, () => Promise.resolve(ensured()))).resolves.toEqual(ensured());
  });

  it('never caches a pending or rejected status, so an approval is seen at once', async () => {
    const { cache } = clocked();
    await cache.get(KEY, () => Promise.resolve(ensured({ status: 'pending' })));
    await cache.get(KEY, () => Promise.resolve(ensured({ status: 'rejected' })));
    const approved = await cache.get(KEY, () => Promise.resolve(ensured()));
    expect(approved.status).toBe('approved');
  });

  it('shows a default-agent change at once after invalidateUser', async () => {
    const { cache } = clocked();
    await cache.get(KEY, () => Promise.resolve(ensured()));
    cache.invalidateUser(USER);
    const got = await cache.get(KEY, () => Promise.resolve(ensured({ defaultAgentId: AGENT_2 })));
    expect(got.defaultAgentId).toBe(AGENT_2);
  });

  it('does not cache, or hand to later requests, a call in flight during an invalidation', async () => {
    const { cache } = clocked();
    let finish: (u: EnsuredUser) => void = () => undefined;
    const stale = cache.get(KEY, () => new Promise<EnsuredUser>((r) => (finish = r)));
    await Promise.resolve();
    cache.invalidateUser(USER);
    const fresh = cache.get(KEY, () => Promise.resolve(ensured({ defaultAgentId: AGENT_2 })));
    finish(ensured());
    expect((await stale).defaultAgentId).toBe(AGENT_1);
    expect((await fresh).defaultAgentId).toBe(AGENT_2);
    const next = await cache.get(KEY, () => Promise.reject(new Error('not called')));
    expect(next.defaultAgentId).toBe(AGENT_2);
  });

  it('never caches a suspended status', async () => {
    const { cache } = clocked();
    const load = vi.fn(() => Promise.resolve(ensured({ status: 'suspended' })));
    await cache.get(KEY, load);
    expect((await cache.get(KEY, load)).status).toBe('suspended');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('drops every identity on clear, so a suspension is seen at once', async () => {
    const { cache } = clocked();
    const keys = [KEY, identityKey('https://issuer', 'b')];
    for (const k of keys) await cache.get(k, () => Promise.resolve(ensured()));
    cache.clear();
    for (const k of keys) {
      const got = await cache.get(k, () => Promise.resolve(ensured({ status: 'suspended' })));
      expect(got.status).toBe('suspended');
    }
  });

  it('does not cache, or hand to later requests, a call in flight during a clear', async () => {
    const { cache } = clocked();
    let finish: (u: EnsuredUser) => void = () => undefined;
    const stale = cache.get(KEY, () => new Promise<EnsuredUser>((r) => (finish = r)));
    await Promise.resolve();
    cache.clear();
    const suspended = () => Promise.resolve(ensured({ status: 'suspended' }));
    const fresh = cache.get(KEY, suspended);
    finish(ensured());
    await stale;
    expect((await fresh).status).toBe('suspended');
    expect((await cache.get(KEY, suspended)).status).toBe('suspended');
  });

  it('evicts the oldest identity beyond the size bound', async () => {
    const { cache } = clocked(1);
    const load = vi.fn(() => Promise.resolve(ensured()));
    await cache.get(KEY, load);
    await cache.get(identityKey('https://issuer', 'b'), load);
    await cache.get(KEY, load);
    expect(load).toHaveBeenCalledTimes(3);
  });
});

describe('invalidatingAgentAdmin', () => {
  it('drops the user entry after SetDefaultAgent and CreateAgent, even when they fail', async () => {
    const cache = { invalidateUser: vi.fn() };
    const admin = {
      setDefaultAgent: vi.fn(() => Promise.resolve({})),
      createAgent: vi.fn(() => Promise.reject(new Error('conflict'))),
    } as unknown as Client<typeof AgentAdmin>;
    const wrapped = invalidatingAgentAdmin(admin, cache);
    await wrapped.setDefaultAgent({ userId: USER, agentId: AGENT_2 });
    await expect(wrapped.createAgent({ userId: USER, handle: '@x' })).rejects.toThrow('conflict');
    expect(cache.invalidateUser.mock.calls).toEqual([[USER], [USER]]);
  });
});

describe('authenticate with a user cache', () => {
  afterEach(() => setAccountCapResolver(undefined));
  const req = { headers: { authorization: 'Bearer good-a' } } as IncomingMessage;

  it('verifies the token on every request but calls EnsureUser once, with the current cap', async () => {
    setAccountCapResolver(() => Promise.resolve(4));
    const ensureUser = vi.fn<(req: unknown) => Promise<EnsuredUser>>(() =>
      Promise.resolve(ensured()),
    );
    const verify = vi.spyOn(stubVerifier, 'verify');
    const deps = {
      verifier: stubVerifier,
      userDirectory: { ensureUser } as unknown as Client<typeof UserDirectory>,
      userCache: createUserCache({ now: () => 0 }),
    };
    await authenticate(deps, req);
    const caller = await authenticate(deps, req);
    expect(caller.defaultAgentId).toBe(AGENT_1);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(ensureUser).toHaveBeenCalledTimes(1);
    expect(ensureUser).toHaveBeenCalledWith(expect.objectContaining({ subject: 'a', cap: 4 }));
    verify.mockRestore();
  });

  it('refuses a pending caller on every request and admits them at once on approval', async () => {
    let status = 'pending';
    const ensureUser = vi.fn(() => Promise.resolve(ensured({ status })));
    const deps = {
      verifier: stubVerifier,
      userDirectory: { ensureUser } as unknown as Client<typeof UserDirectory>,
      userCache: createUserCache({ now: () => 0 }),
    };
    await expect(authenticate(deps, req)).rejects.toBeInstanceOf(AccountGateError);
    status = 'approved';
    await expect(authenticate(deps, req)).resolves.toMatchObject({ userId: USER });
    expect(ensureUser).toHaveBeenCalledTimes(2);
  });
});
