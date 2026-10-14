/** How long a fetched credential is cached. */
export const CACHE_TTL_MS = 300_000;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

/** Options for {@link createVault}. */
export interface VaultOptions {
  addr: string;
  token: string;
  /** KV v2 path including mount, e.g. `secret/llm/anthropic`. */
  secretPath: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Cached reader for the provider API key. */
export interface Vault {
  /** Return the api_key, from cache while fresh. */
  getApiKey(): Promise<string>;
  /** Drop the cache so the next read refetches (call on provider 401). */
  invalidate(): void;
}

function urlFor(addr: string, secretPath: string): string {
  const [mount, ...rest] = secretPath.split('/').filter((s) => s !== '');
  if (mount === undefined || rest.length === 0) {
    throw new Error('ANTHROPIC_SECRET_PATH must be <mount>/<path>');
  }
  return `${addr.replace(/\/+$/, '')}/v1/${mount}/data/${rest.join('/')}`;
}

function extractKey(body: unknown): string | undefined {
  const data = (body as { data?: { data?: { api_key?: unknown } } } | null)?.data?.data;
  const key = data?.api_key;
  return typeof key === 'string' && key !== '' ? key : undefined;
}

async function loadKey(opts: VaultOptions, doFetch: typeof fetch): Promise<string> {
  const res = await doFetch(urlFor(opts.addr, opts.secretPath), {
    headers: { 'X-Vault-Token': opts.token },
  });
  if (res.status < HTTP_OK_MIN || res.status > HTTP_OK_MAX) {
    throw new Error(`vault read failed: HTTP ${res.status}`);
  }
  const key = extractKey(await res.json());
  if (key === undefined) {
    throw new Error(`vault secret ${opts.secretPath} has no api_key field`);
  }
  return key;
}

/**
 * Create a Vault KV v2 reader that caches the api_key for CACHE_TTL_MS.
 * @param opts - Vault address, token, secret path and optional fetch/clock.
 * @returns the vault reader.
 */
export function createVault(opts: VaultOptions): Vault {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  let cached: { key: string; expires: number } | undefined;
  return {
    async getApiKey() {
      if (cached !== undefined && cached.expires > now()) return cached.key;
      const key = await loadKey(opts, doFetch);
      cached = { key, expires: now() + CACHE_TTL_MS };
      return key;
    },
    invalidate() {
      cached = undefined;
    },
  };
}
