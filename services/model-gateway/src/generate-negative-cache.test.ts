import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { loadConnections } from './connected.js';
import { ID, KEY, apiKey, errOf, okReply, req, setup, sub } from './generate.test.helpers.js';
import { NEGATIVE_CACHE_TTL_MS, createCredentialStore } from './vault.js';

type Mode = 'normal' | 'down' | 'route-404';

/** A real credential store over an in-memory fake Vault KV v2 that can be switched off. */
function fakeVault(initial: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(initial));
  let mode: Mode = 'normal';
  let t = 0;
  const reads = vi.fn();
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (mode === 'down') return new Response('{}', { status: 503 });
    if (mode === 'route-404') {
      return new Response(JSON.stringify({ errors: ['no handler for route'] }), { status: 404 });
    }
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
    /** Write straight to Vault, bypassing this replica's cache (as another replica would). */
    setOutOfBand: (provider: string, value: unknown) => void data.set(provider, value),
    setMode: (m: Mode) => void (mode = m),
    advance: (ms: number) => void (t += ms),
  };
}

const logger = { info: vi.fn(), warn: vi.fn() };

describe('Generate with a negative credential cache', () => {
  const onlyAnthropic = { anthropic: apiKey() };
  const run = (vault: ReturnType<typeof fakeVault>) =>
    setup(
      vi.fn(async () => okReply),
      {},
      undefined,
      vault.store,
    );

  it('fails Unavailable while Vault is down even when the missing providers were just read as misses', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler, adapters } = run(vault);
    await handler(req());
    expect(vault.reads).toHaveBeenCalledTimes(3);
    vault.setMode('down');
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'vault unavailable']);
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
  });

  it('fails Unavailable, not provider_not_connected, on a Vault route 404 after a cached miss', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler } = run(vault);
    await handler(req());
    vault.setMode('route-404');
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.Unavailable, 'vault unavailable']);
  });

  it('keeps serving from cache while Vault is down when every provider credential is cached', async () => {
    const vault = fakeVault();
    const { handler, adapters } = run(vault);
    await vault.store.put(ID, 'anthropic', apiKey());
    await vault.store.put(ID, 'openai', apiKey('sk-openai'));
    await vault.store.put(ID, 'openrouter', apiKey('sk-or'));
    vault.setMode('down');
    expect((await handler(req())).provider).toBe('anthropic');
    expect(adapters.anthropic.generate).toHaveBeenCalledTimes(1);
  });

  it('reports provider_needs_reauth for a subscription written out of band after a cached miss', async () => {
    const vault = fakeVault(onlyAnthropic);
    const { handler, adapters } = run(vault);
    await handler(req());
    vault.setOutOfBand('openai', sub({ status: 'needs_reauth' }));
    const err = await errOf(handler(req({ provider: 'openai', model: 'gpt-5' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'provider_needs_reauth']);
    expect(adapters.openai.generate).not.toHaveBeenCalled();
  });

  it('sees a key stored (PUT) or removed (DELETE) on the same instance immediately', async () => {
    const vault = fakeVault();
    const { handler } = run(vault);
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

describe('loadConnections with a cached miss', () => {
  const load = (vault: ReturnType<typeof fakeVault>, allowCachedMiss: boolean) =>
    loadConnections(vault.store, logger, ID, undefined, { allowCachedMiss });

  it('serves a not-connected miss from cache only when the caller opts in, for NEGATIVE_CACHE_TTL_MS', async () => {
    const vault = fakeVault({ anthropic: apiKey() });
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(3);
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(3);
    vault.advance(NEGATIVE_CACHE_TTL_MS + 1);
    await load(vault, true);
    expect(vault.reads).toHaveBeenCalledTimes(5);
  });

  it('re-reads misses by default so an outage rejects with Unavailable', async () => {
    const vault = fakeVault({ anthropic: apiKey() });
    await load(vault, true);
    vault.setMode('down');
    expect((await load(vault, true)).has('anthropic')).toBe(true);
    await expect(load(vault, false)).rejects.toMatchObject({ code: Code.Unavailable });
  });
});
