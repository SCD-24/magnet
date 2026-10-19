import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { ID, KEY, apiKey, errOf, okReply, req, setup } from './generate.test.helpers.js';
import { NEGATIVE_CACHE_TTL_MS, createCredentialStore } from './vault.js';

/** A real credential store over an in-memory fake Vault KV v2 that can be switched off. */
function fakeVault(initial: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(initial));
  let down = false;
  let t = 0;
  const reads = vi.fn();
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (down) return new Response('{}', { status: 503 });
    const provider = url.split('/').pop() ?? '';
    if (init.method === 'GET') {
      reads(provider);
      const hit = data.get(provider);
      return hit === undefined
        ? new Response(JSON.stringify({ errors: [] }), { status: 404 })
        : new Response(JSON.stringify({ data: { data: hit } }), { status: 200 });
    }
    if (init.method === 'POST') {
      data.set(provider, (JSON.parse(init.body as string) as { data: unknown }).data);
    } else data.delete(provider);
    return new Response(null, { status: 204 });
  });
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 't',
    fetch: fetchMock as unknown as typeof fetch,
    now: () => t,
  });
  return {
    store,
    reads,
    setDown: (v: boolean) => void (down = v),
    advance: (ms: number) => void (t += ms),
  };
}

describe('Generate with a negative credential cache', () => {
  const onlyAnthropic = { anthropic: apiKey() };

  it('serves an Anthropic-only user from cache with zero Vault reads while Vault is down', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler, adapters } = setup(
      vi.fn(async () => okReply),
      {},
      undefined,
      vault.store,
    );
    await handler(req());
    expect(vault.reads).toHaveBeenCalledTimes(3);
    vault.reads.mockClear();
    vault.setDown(true);
    const res = await handler(req());
    expect(res.provider).toBe('anthropic');
    expect(vault.reads).not.toHaveBeenCalled();
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(2);
  });

  it('fails Unavailable once the misses expire while Vault is down', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler } = setup(
      vi.fn(async () => okReply),
      {},
      undefined,
      vault.store,
    );
    await handler(req());
    vault.setDown(true);
    vault.advance(NEGATIVE_CACHE_TTL_MS + 1);
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'vault unavailable']);
  });

  it('sees a key stored (PUT) or removed (DELETE) on the same instance immediately', async () => {
    const vault = fakeVault();
    const { handler } = setup(
      vi.fn(async () => okReply),
      {},
      undefined,
      vault.store,
    );
    const before = await errOf(handler(req()));
    expect(before.rawMessage).toBe('provider_not_connected');
    await vault.store.put(ID, 'anthropic', apiKey(KEY));
    // The fake Vault is keyed by provider only, so the stored key is readable after PUT.
    expect((await handler(req())).provider).toBe('anthropic');
    await vault.store.delete(ID, 'anthropic');
    const after = await errOf(handler(req()));
    expect(after.rawMessage).toBe('provider_not_connected');
  });
});
