import { describe, expect, it, vi } from 'vitest';
import { createCredentialStore } from './vault.js';
import type { Credential } from './vault.js';
import {
  AuthModeUnavailableError,
  CAS_MAX_ATTEMPTS,
  ConnectionWriteConflictError,
} from './vault-cas.js';

const SECRET = 'sk-ant-super-secret';
const UID = '01HZX3K8M2N4P5Q6R7S8T9V0WX';
const CRED: Credential = { kind: 'api_key', apiKey: SECRET, keyHint: '…cret', connectedAt: 1 };
const SUB: Credential = {
  kind: 'subscription',
  accessToken: 'at-secret',
  refreshToken: 'rt-secret',
  expiresAt: 9,
  label: 'me@example.com',
  connectedAt: 2,
  status: 'active',
};
const CONFLICT = ['check-and-set parameter did not match the current version'];
const both = (authMode: string) => ({ apiKey: CRED, subscription: SUB, authMode });

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

type Post = { options: { cas: number }; data: unknown };

/**
 * One KV v2 secret with versions and check-and-set, shared by every replica it makes.
 * `beforeNextWrite` runs once, after the next POST arrives and before its cas is checked.
 */
function casVault(initial?: unknown) {
  let data = initial;
  let version = initial === undefined ? 0 : 1;
  let hook: (() => Promise<unknown>) | undefined;
  const posts: Post[] = [];
  const fetchFn = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      if (data === undefined) return reply({ errors: [] }, 404);
      return reply({ data: { data, metadata: { version } } });
    }
    const body = JSON.parse(init.body as string) as Post;
    posts.push(body);
    const run = hook;
    hook = undefined;
    if (run !== undefined) await run();
    if (body.options.cas !== version) return reply({ errors: CONFLICT }, 400);
    data = body.data;
    version += 1;
    return reply({ data: { version } });
  });
  const f = fetchFn as unknown as typeof fetch;
  const replica = () =>
    createCredentialStore({ addr: 'http://vault:8200', token: 'tok', fetch: f });
  return {
    replica,
    fetchFn,
    stored: () => data,
    cas: () => posts.map((p) => p.options.cas),
    beforeNextWrite: (run: () => Promise<unknown>) => void (hook = run),
  };
}

describe('connection document check-and-set', () => {
  it('keeps both parts when two replicas write different parts on the same version', async () => {
    const vault = casVault();
    const [a, b] = [vault.replica(), vault.replica()];
    vault.beforeNextWrite(() => b.put(UID, 'anthropic', SUB));
    await a.put(UID, 'anthropic', CRED);
    expect(vault.stored()).toEqual(both('subscription'));
    expect(vault.cas()).toEqual([0, 0, 1]);
  });

  it('keeps the part and the new mode when a write races a mode change', async () => {
    const vault = casVault(both('api_key'));
    const [a, b] = [vault.replica(), vault.replica()];
    const key = { ...CRED, keyHint: '…new2' };
    vault.beforeNextWrite(() => b.setAuthMode(UID, 'anthropic', 'subscription'));
    await a.put(UID, 'anthropic', key);
    expect(vault.stored()).toEqual({ apiKey: key, subscription: SUB, authMode: 'subscription' });
    expect(vault.cas()).toEqual([1, 1, 2]);
  });

  it('fails with a fixed error and no secret once retries run out', async () => {
    const fetchFn = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === 'GET'
        ? reply({ data: { data: both('api_key'), metadata: { version: 3 } } })
        : reply({ errors: CONFLICT }, 400),
    );
    const f = fetchFn as unknown as typeof fetch;
    const store = createCredentialStore({ addr: 'http://vault:8200', token: 'tok', fetch: f });
    const err = await store.put(UID, 'anthropic', CRED).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionWriteConflictError);
    expect((err as Error).message).toBe('vault write conflict: retries exhausted');
    for (const secret of [SECRET, 'at-secret', 'rt-secret']) {
      expect((err as Error).message).not.toContain(secret);
    }
    const posts = fetchFn.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(posts).toHaveLength(CAS_MAX_ATTEMPTS);
  });

  it('upgrades an old single-credential document on first write, at its version', async () => {
    const vault = casVault(CRED);
    await vault.replica().put(UID, 'anthropic', SUB);
    expect(vault.stored()).toEqual(both('api_key'));
    expect(vault.cas()).toEqual([1]);
  });
});

describe('setAuthMode', () => {
  it('changes only the mode and a cached read sees it', async () => {
    const vault = casVault(both('api_key'));
    const store = vault.replica();
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    await store.setAuthMode(UID, 'anthropic', 'subscription');
    expect(vault.stored()).toEqual(both('subscription'));
    expect(vault.cas()).toEqual([1]);
    const reads = vault.fetchFn.mock.calls.length;
    expect(await store.get(UID, 'anthropic')).toEqual(SUB);
    expect(vault.fetchFn).toHaveBeenCalledTimes(reads);
  });

  it.each([
    ['no connection is stored', undefined],
    ['the part for the mode is not stored', { apiKey: CRED, authMode: 'api_key' }],
  ])('refuses when %s', async (_name, initial) => {
    const vault = casVault(initial);
    const err = await vault
      .replica()
      .setAuthMode(UID, 'anthropic', 'subscription')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthModeUnavailableError);
    expect(vault.stored()).toEqual(initial);
    expect(vault.cas()).toEqual([]);
  });
});

describe('markNeedsReauth', () => {
  it('marks the subscription that still holds the rejected token', async () => {
    const vault = casVault(both('subscription'));
    await vault.replica().markNeedsReauth(UID, 'anthropic', 'at-secret');
    expect(vault.stored()).toEqual({
      ...both('subscription'),
      subscription: { ...SUB, status: 'needs_reauth' },
    });
  });

  it('keeps a sign-in that lands between the read and the write', async () => {
    const vault = casVault(both('subscription'));
    const [a, b] = [vault.replica(), vault.replica()];
    const fresh = { ...SUB, accessToken: 'at-fresh' };
    vault.beforeNextWrite(() => b.put(UID, 'anthropic', fresh));
    await a.markNeedsReauth(UID, 'anthropic', 'at-secret');
    expect(vault.stored()).toEqual({ apiKey: CRED, subscription: fresh, authMode: 'subscription' });
    expect(vault.cas()).toEqual([1, 1]);
  });

  it.each([
    ['a newer sign-in is stored', both('subscription'), 'at-old'],
    ['only an api key is stored', { apiKey: CRED, authMode: 'api_key' }, 'at-secret'],
    ['no connection is stored', undefined, 'at-secret'],
  ])('writes nothing when %s', async (_name, initial, token) => {
    const vault = casVault(initial);
    await vault.replica().markNeedsReauth(UID, 'anthropic', token);
    expect(vault.stored()).toEqual(initial);
    expect(vault.cas()).toEqual([]);
  });
});
