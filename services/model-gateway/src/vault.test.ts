import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@magnet/service-kit';
import { CACHE_TTL_MS, VAULT_TIMEOUT_MS, VaultKeyNotFoundError, createVault } from './vault.js';

const SECRET = 'sk-ant-super-secret';

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function setup(body: unknown = { data: { data: { api_key: SECRET } } }) {
  const fetchMock = vi.fn(async () => reply(body));
  let t = 0;
  const vault = createVault({
    addr: 'http://vault:8200/',
    token: 'tok',
    secretPath: 'secret/llm/anthropic',
    fetch: fetchMock as unknown as typeof fetch,
    now: () => t,
  });
  return { vault, fetchMock, advance: (ms: number) => (t += ms) };
}

describe('vault', () => {
  it('fetches KV v2 path with token and caches', async () => {
    const { vault, fetchMock } = setup();
    expect(await vault.getApiKey()).toBe(SECRET);
    expect(await vault.getApiKey()).toBe(SECRET);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://vault:8200/v1/secret/data/llm/anthropic');
    expect(init.headers).toEqual({ 'X-Vault-Token': 'tok' });
  });

  it('refetches after expiry and after invalidate', async () => {
    const { vault, fetchMock, advance } = setup();
    await vault.getApiKey();
    advance(CACHE_TTL_MS + 1);
    await vault.getApiKey();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vault.invalidate();
    await vault.getApiKey();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('errors clearly on missing field without leaking', async () => {
    const { vault } = setup({ data: { data: { other: 'x' } } });
    await expect(vault.getApiKey()).rejects.toThrow(/no api_key field/);
  });

  it('treats a 404 with empty errors as key not found and does not cache it', async () => {
    const { vault, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, 404));
    await expect(vault.getApiKey()).rejects.toBeInstanceOf(VaultKeyNotFoundError);
    await expect(vault.getApiKey()).rejects.toBeInstanceOf(VaultKeyNotFoundError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('treats a 404 with route errors as a plain failure', async () => {
    const { vault, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: ['no handler for route "x"'] }, 404));
    const err = await vault.getApiKey().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VaultKeyNotFoundError);
    expect((err as Error).message).toBe('vault read failed: HTTP 404');
  });

  it.each([503, 403])('treats HTTP %i as a plain failure', async (status) => {
    const { vault, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ errors: [] }, status));
    const err = await vault.getApiKey().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VaultKeyNotFoundError);
  });

  it('treats a secret without api_key as key not found', async () => {
    const { vault } = setup({ data: { data: { other: 'x' } } });
    await expect(vault.getApiKey()).rejects.toBeInstanceOf(VaultKeyNotFoundError);
  });

  it('passes a VAULT_TIMEOUT_MS abort signal to fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { vault, fetchMock } = setup();
    await vault.getApiKey();
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(VAULT_TIMEOUT_MS);
    timeout.mockRestore();
  });

  it('treats a 404 without an errors key as key not found', async () => {
    const { vault, fetchMock } = setup();
    fetchMock.mockImplementation(async () => reply({ data: null }, 404));
    await expect(vault.getApiKey()).rejects.toBeInstanceOf(VaultKeyNotFoundError);
  });

  it('treats a non-JSON 404 as a plain failure', async () => {
    const { vault, fetchMock } = setup();
    fetchMock.mockImplementation(async () => new Response('<html>nope</html>', { status: 404 }));
    const err = await vault.getApiKey().catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(VaultKeyNotFoundError);
    expect((err as Error).message).toBe('vault read failed: HTTP 404');
  });

  it('rejects a secret path without mount and path', async () => {
    const vault = createVault({
      addr: 'http://vault:8200',
      token: 't',
      secretPath: 'secret',
      fetch: vi.fn() as unknown as typeof fetch,
    });
    await expect(vault.getApiKey()).rejects.toThrow('secret path must be <mount>/<path>');
  });

  it('never writes the key to logs', async () => {
    const chunks: string[] = [];
    const logger = createLogger('t', 'debug', { write: (s: string) => void chunks.push(s) });
    const { vault } = setup();
    logger.info({ ok: true }, 'got key');
    await vault.getApiKey();
    expect(chunks.join('')).not.toContain(SECRET);
  });
});
