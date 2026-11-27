import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@magnet/service-kit';
import {
  CACHE_MAX_ENTRIES,
  CACHE_TTL_MS,
  NEGATIVE_CACHE_TTL_MS,
  VAULT_TIMEOUT_MS,
  createCredentialStore,
} from './vault.js';
import type { Credential } from './vault.js';

const SECRET = 'sk-ant-super-secret';
const UID = '01HZX3K8M2N4P5Q6R7S8T9V0WX';
const CRED: Credential = { kind: 'api_key', apiKey: SECRET, keyHint: '…cret', connectedAt: 1 };
/** As toSubscription (subscription-oauth.ts) writes it. */
const SUB: Credential = {
  kind: 'subscription',
  accessToken: 'at-secret',
  refreshToken: 'rt-secret',
  expiresAt: 9,
  label: 'me@example.com',
  connectedAt: 2,
  status: 'active',
};
const NO_CONTENT = (): Response => new Response(null, { status: 204 });

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function setup(body: unknown = { data: { data: CRED } }) {
  const fetchMock = vi.fn(async () => reply(body));
  let t = 0;
  const store = createCredentialStore({
    addr: 'http://vault:8200/',
    token: 'tok',
    fetch: fetchMock as unknown as typeof fetch,
    now: () => t,
  });
  return { store, fetchMock, advance: (ms: number) => (t += ms) };
}

/** A real store over an in-memory KV v2 holding one secret; `stored()` is its current data. */
function memVault(initial?: unknown) {
  let data = initial;
  let version = initial === undefined ? 0 : 1;
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') data = (JSON.parse(init.body as string) as { data: unknown }).data;
    if (init.method === 'POST') version += 1;
    if (init.method !== 'GET') return NO_CONTENT();
    if (data === undefined) return reply({ errors: [] }, 404);
    return reply({ data: { data, metadata: { version } } });
  });
  const f = fetchMock as unknown as typeof fetch;
  const store = createCredentialStore({ addr: 'http://vault:8200', token: 'tok', fetch: f });
  return { store, fetchMock, stored: () => data };
}

describe('credential store', () => {
  it('gets from the per-user KV v2 path with token and caches', async () => {
    const { store, fetchMock } = setup();
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://vault:8200/v1/secret/data/users/${UID}/llm/anthropic`);
    expect(init.headers).toEqual({ 'X-Vault-Token': 'tok' });
  });

  it('refetches after expiry and after invalidate', async () => {
    const { store, fetchMock, advance } = setup();
    await store.get(UID, 'openai');
    advance(CACHE_TTL_MS + 1);
    await store.get(UID, 'openai');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    store.invalidate(UID, 'openai');
    await store.get(UID, 'openai');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('puts data wrapped for KV v2 and warms the cache', async () => {
    const { store, fetchMock } = memVault();
    await store.put(UID, 'typesafe', CRED);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe(`http://vault:8200/v1/secret/data/users/${UID}/llm/typesafe`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      options: { cas: 0 },
      data: { apiKey: CRED, authMode: 'api_key' },
    });
    expect(await store.get(UID, 'typesafe')).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('deletes via KV v2 metadata and clears the cache', async () => {
    const { store, fetchMock } = setup();
    await store.get(UID, 'typesafe');
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    await store.delete(UID, 'typesafe');
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe(`http://vault:8200/v1/secret/metadata/users/${UID}/llm/typesafe`);
    expect(init.method).toBe('DELETE');
    await store.get(UID, 'typesafe');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stores, reads and deletes pending flows under llm-pending', async () => {
    const flow = { verifier: 'v', state: 's', expiresAt: 5 };
    const { store, fetchMock } = setup({ data: { data: flow } });
    await store.putPending(UID, 'anthropic', flow);
    expect(await store.getPending(UID, 'anthropic')).toEqual(flow);
    await store.deletePending(UID, 'anthropic');
    const urls = fetchMock.mock.calls.map((c) => (c as unknown[])[0]);
    expect(urls[0]).toBe(`http://vault:8200/v1/secret/data/users/${UID}/llm-pending/anthropic`);
    expect(urls[2]).toBe(`http://vault:8200/v1/secret/metadata/users/${UID}/llm-pending/anthropic`);
  });

  it('returns undefined for a 404 with empty errors and serves the miss from cache only on opt-in', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    const allow = { allowCachedMiss: true };
    expect(await store.get(UID, 'anthropic')).toBeUndefined();
    expect(await store.get(UID, 'anthropic', allow)).toBeUndefined();
    expect(await store.get(UID, 'anthropic', allow)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-reads a cached miss by default so an outage or an out-of-band write is seen', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    expect(await store.get(UID, 'openai', { allowCachedMiss: true })).toBeUndefined();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 503));
    await expect(store.get(UID, 'openai')).rejects.toThrow('HTTP 503');
    fetchMock.mockImplementation(async () => reply({ errors: ['no handler for route "x"'] }, 404));
    await expect(store.get(UID, 'openai')).rejects.toThrow('HTTP 404');
    const sub = { ...CRED, kind: 'subscription', status: 'needs_reauth', accessToken: 'at' };
    fetchMock.mockImplementation(async () => reply({ data: { data: sub } }));
    expect(await store.get(UID, 'openai')).toEqual(sub);
  });

  it('always serves a cached credential, with or without opt-in', async () => {
    const { store, fetchMock } = setup();
    await store.get(UID, 'anthropic');
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 503));
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    expect(await store.get(UID, 'anthropic', { allowCachedMiss: true })).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refetches a cached miss once NEGATIVE_CACHE_TTL_MS has passed', async () => {
    const { store, fetchMock, advance } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    const allow = { allowCachedMiss: true };
    expect(await store.get(UID, 'anthropic', allow)).toBeUndefined();
    advance(NEGATIVE_CACHE_TTL_MS - 1);
    expect(await store.get(UID, 'anthropic', allow)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(async () => reply({ data: { data: CRED } }));
    advance(2);
    expect(await store.get(UID, 'anthropic', allow)).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache route 404s or Vault errors as misses', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: ['no handler for route "x"'] }, 404));
    await expect(store.get(UID, 'anthropic')).rejects.toThrow('HTTP 404');
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 503));
    await expect(store.get(UID, 'anthropic')).rejects.toThrow('HTTP 503');
    fetchMock.mockImplementation(async () => reply({ data: { data: CRED } }));
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('put, delete and invalidate drop a cached miss', async () => {
    const { store, fetchMock } = setup();
    const allow = { allowCachedMiss: true };
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    await store.get(UID, 'anthropic', allow);
    await store.get(UID, 'openai', allow);
    await store.get(UID, 'openrouter', allow);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockImplementationOnce(async () => reply({ errors: [] }, 404));
    fetchMock.mockImplementationOnce(async () => NO_CONTENT());
    await store.put(UID, 'anthropic', CRED);
    expect(await store.get(UID, 'anthropic', allow)).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    fetchMock.mockImplementationOnce(async () => NO_CONTENT());
    await store.delete(UID, 'openai');
    expect(await store.get(UID, 'openai', allow)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(7);
    store.invalidate(UID, 'openrouter');
    await store.get(UID, 'openrouter', allow);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('drops the cached credential or miss when a write fails, as it may still have applied', async () => {
    const { store, fetchMock } = setup();
    const allow = { allowCachedMiss: true };
    await store.get(UID, 'anthropic');
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    await store.get(UID, 'openai', allow);
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 503));
    await expect(store.delete(UID, 'anthropic')).rejects.toThrow('HTTP 503');
    await expect(store.setAuthMode(UID, 'openai', 'api_key')).rejects.toThrow('HTTP 503');
    await expect(store.get(UID, 'anthropic')).rejects.toThrow('HTTP 503');
    await expect(store.get(UID, 'openai', allow)).rejects.toThrow('HTTP 503');
  });

  it('does not let a miss read before put repopulate the cache over it', async () => {
    const { store, fetchMock } = setup();
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => (release = res)));
    const pending = store.get(UID, 'anthropic');
    fetchMock.mockImplementationOnce(async () => reply({ errors: [] }, 404));
    fetchMock.mockImplementationOnce(async () => NO_CONTENT());
    await store.put(UID, 'anthropic', CRED);
    release(reply({ errors: [] }, 404));
    expect(await pending).toBeUndefined();
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('bounds cached misses and credentials together', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    for (let i = 0; i <= CACHE_MAX_ENTRIES; i++) {
      await store.get(`01HZX3K8M2N4P5Q6R7S8${String(i).padStart(6, '0')}`, 'openai');
    }
    await store.get('01HZX3K8M2N4P5Q6R7S8000000', 'openai');
    expect(fetchMock).toHaveBeenCalledTimes(CACHE_MAX_ENTRIES + 2);
  });

  it('returns undefined for a 404 without an errors key or a malformed secret', async () => {
    const { store, fetchMock } = setup({ data: { data: { other: 'x' } } });
    expect(await store.get(UID, 'anthropic')).toBeUndefined();
    fetchMock.mockImplementation(async () => reply({ data: null }, 404));
    expect(await store.get(UID, 'openai')).toBeUndefined();
  });

  it('treats a 404 with route errors as a plain failure', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: ['no handler for route "x"'] }, 404));
    await expect(store.get(UID, 'anthropic')).rejects.toThrow('vault read failed: HTTP 404');
  });

  it('treats a non-JSON 404 as a plain failure', async () => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => new Response('<html>nope</html>', { status: 404 }));
    await expect(store.get(UID, 'anthropic')).rejects.toThrow('vault read failed: HTTP 404');
  });

  it.each([503, 403])('treats HTTP %i as a plain failure', async (status) => {
    const { store, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, status));
    await expect(store.get(UID, 'anthropic')).rejects.toThrow(`HTTP ${status}`);
    await expect(store.put(UID, 'anthropic', CRED)).rejects.toThrow(`HTTP ${status}`);
  });

  it('rejects invalid user ids and providers before any request', async () => {
    const { store, fetchMock } = setup();
    await expect(store.get('../x', 'anthropic')).rejects.toThrow('invalid user id');
    await expect(store.get(UID, 'bogus')).rejects.toThrow('invalid provider');
    await expect(store.put('nope', 'openai', CRED)).rejects.toThrow('invalid user id');
    await expect(store.delete(UID, '../a')).rejects.toThrow('invalid provider');
    await expect(store.getPending('x', 'openai')).rejects.toThrow('invalid user id');
    expect(() => store.invalidate(UID, 'zzz')).toThrow('invalid provider');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Q4: rejects the system user id, accepts a normal ULID', async () => {
    const { store, fetchMock } = setup();
    const system = '0'.repeat(26);
    await expect(store.get(system, 'anthropic')).rejects.toThrow('invalid user id');
    await expect(store.hasHandle(system, 'web-search')).rejects.toThrow('invalid user id');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
  });

  it('bounds the cache by evicting the oldest entry', async () => {
    const { store, fetchMock } = setup({ data: { data: CRED, metadata: { version: 1 } } });
    for (let i = 0; i <= CACHE_MAX_ENTRIES; i++) {
      await store.put(`01HZX3K8M2N4P5Q6R7S8${String(i).padStart(6, '0')}`, 'openai', CRED);
    }
    await store.get('01HZX3K8M2N4P5Q6R7S8000000', 'openai');
    // Each put reads the stored document before writing it.
    expect(fetchMock).toHaveBeenCalledTimes(2 * (CACHE_MAX_ENTRIES + 1) + 1);
  });

  it('does not cache a get that was in flight when delete happened', async () => {
    const { store, fetchMock } = setup();
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => (release = res)));
    const pending = store.get(UID, 'anthropic');
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    await store.delete(UID, 'anthropic');
    release(reply({ data: { data: CRED } }));
    await pending;
    await store.get(UID, 'anthropic');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns the value but skips caching when an unrelated mutation happens mid-get', async () => {
    const { store, fetchMock } = setup();
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((res) => (release = res)));
    const pending = store.get(UID, 'anthropic');
    store.invalidate(UID, 'openai');
    release(reply({ data: { data: CRED } }));
    expect(await pending).toEqual(CRED);
    await store.get(UID, 'anthropic');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('passes a VAULT_TIMEOUT_MS abort signal to fetch and never follows a redirect (#819)', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { store, fetchMock } = setup();
    await store.get(UID, 'anthropic');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.redirect).toBe('error');
    expect(timeout).toHaveBeenCalledWith(VAULT_TIMEOUT_MS);
    timeout.mockRestore();
  });

  it('never writes the key to logs', async () => {
    const chunks: string[] = [];
    const logger = createLogger('t', 'debug', { write: (s: string) => void chunks.push(s) });
    const { store } = setup();
    logger.info({ ok: true }, 'got key');
    await store.get(UID, 'anthropic');
    expect(chunks.join('')).not.toContain(SECRET);
  });
});

describe('connection document', () => {
  const both = (authMode: string) => ({ apiKey: CRED, subscription: SUB, authMode });

  it('reads an old single-credential api_key record as key only, api_key mode', async () => {
    const { store } = memVault(CRED);
    expect(await store.getConnection(UID, 'anthropic')).toEqual({
      apiKey: CRED,
      authMode: 'api_key',
    });
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
  });

  it('reads an old single-credential subscription record as subscription only', async () => {
    const { store } = memVault(SUB);
    expect(await store.getConnection(UID, 'openai')).toEqual({
      subscription: SUB,
      authMode: 'subscription',
    });
    expect(await store.get(UID, 'openai')).toEqual(SUB);
  });

  it('keeps the subscription and the mode when a key is saved after it', async () => {
    const { store, stored } = memVault(SUB);
    await store.put(UID, 'anthropic', CRED);
    expect(stored()).toEqual(both('subscription'));
    expect(await store.get(UID, 'anthropic')).toEqual(SUB);
  });

  it('keeps the key and the mode when a subscription is saved after it', async () => {
    const { store, stored } = memVault(CRED);
    await store.put(UID, 'anthropic', SUB);
    expect(stored()).toEqual(both('api_key'));
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
  });

  it('sets the mode from the first credential saved', async () => {
    const { store, stored } = memVault();
    await store.put(UID, 'openai', SUB);
    expect(stored()).toEqual({ subscription: SUB, authMode: 'subscription' });
  });

  it('rewrites only the part of the same kind', async () => {
    const { store, stored } = memVault(both('api_key'));
    const next = { ...SUB, accessToken: 'at-2' };
    await store.put(UID, 'anthropic', next);
    expect(stored()).toEqual({ apiKey: CRED, subscription: next, authMode: 'api_key' });
  });

  it('get falls back to the other part when the mode part is missing', async () => {
    const { store } = memVault({ subscription: SUB, authMode: 'api_key' });
    expect(await store.get(UID, 'anthropic')).toEqual(SUB);
  });

  it('a write replaces the cached read', async () => {
    const { store, fetchMock } = memVault(CRED);
    expect(await store.get(UID, 'anthropic')).toEqual(CRED);
    await store.put(UID, 'anthropic', SUB);
    expect(await store.getConnection(UID, 'anthropic')).toEqual(both('api_key'));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
