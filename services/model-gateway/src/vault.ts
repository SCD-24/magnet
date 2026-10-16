/** How long a fetched credential is cached. */
export const CACHE_TTL_MS = 300_000;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_NOT_FOUND = 404;
/** Max time one Vault read may take before it fails (treated as Vault unavailable). */
export const VAULT_TIMEOUT_MS = 5_000;

/**
 * Thrown when the Vault secret is genuinely missing: a KV v2 404 with no route errors
 * (absent, deleted or destroyed secret), or a secret without an api_key field.
 */
export class VaultKeyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultKeyNotFoundError';
  }
}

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
    throw new Error('secret path must be <mount>/<path>');
  }
  return `${addr.replace(/\/+$/, '')}/v1/${mount}/data/${rest.join('/')}`;
}

/**
 * True when a 404 is KV v2's "secret not found" rather than a misroute. A missing secret
 * replies with an empty `errors` list (or deleted-version metadata); an unknown mount or
 * route replies with a non-empty `errors` list such as "no handler for route".
 */
async function isSecretNotFound(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => undefined)) as { errors?: unknown } | undefined;
  if (body === undefined || body === null || typeof body !== 'object') return false;
  const { errors } = body;
  return errors === undefined || (Array.isArray(errors) && errors.length === 0);
}

function extractKey(body: unknown): string | undefined {
  const data = (body as { data?: { data?: { api_key?: unknown } } } | null)?.data?.data;
  const key = data?.api_key;
  return typeof key === 'string' && key !== '' ? key : undefined;
}

async function loadKey(opts: VaultOptions, doFetch: typeof fetch): Promise<string> {
  const res = await doFetch(urlFor(opts.addr, opts.secretPath), {
    headers: { 'X-Vault-Token': opts.token },
    signal: AbortSignal.timeout(VAULT_TIMEOUT_MS),
  });
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) {
    throw new VaultKeyNotFoundError(`vault secret ${opts.secretPath} not found`);
  }
  if (res.status < HTTP_OK_MIN || res.status > HTTP_OK_MAX) {
    throw new Error(`vault read failed: HTTP ${res.status}`);
  }
  const key = extractKey(await res.json());
  if (key === undefined) {
    throw new VaultKeyNotFoundError(`vault secret ${opts.secretPath} has no api_key field`);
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
