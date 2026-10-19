import { PROVIDERS } from './config.js';
import type { Provider } from './config.js';

/** How long a fetched credential is cached. */
export const CACHE_TTL_MS = 300_000;
/** How long a "not connected" lookup is cached; a connect made on another replica is visible within this. */
export const NEGATIVE_CACHE_TTL_MS = 30_000;
/** Max cached (user, provider) entries, hits and misses together; the oldest entry is evicted beyond this. */
export const CACHE_MAX_ENTRIES = 1_000;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_NOT_FOUND = 404;
const MOUNT = 'secret';
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Max time one Vault call may take before it fails (treated as Vault unavailable). */
export const VAULT_TIMEOUT_MS = 5_000;

/**
 * Thrown when the Vault secret is genuinely missing: a KV v2 404 with no route errors
 * (absent, deleted or destroyed secret), or a secret without the expected fields.
 */
export class VaultKeyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultKeyNotFoundError';
  }
}

/** A stored provider credential. */
export type Credential =
  | { kind: 'api_key'; apiKey: string; keyHint: string; connectedAt: number }
  | {
      kind: 'subscription';
      accessToken: string;
      refreshToken: string;
      expiresAt: number;
      accountId?: string;
      label: string;
      connectedAt: number;
      status: 'active' | 'needs_reauth';
    };

/** A pending OAuth (PKCE) flow. */
export interface PendingFlow {
  verifier: string;
  state: string;
  expiresAt: number;
}

/** Options for {@link createCredentialStore}. */
export interface CredentialStoreOptions {
  addr: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Options for {@link CredentialStore.get}. */
export interface GetOptions {
  /** Accept a cached "not connected" miss (at most NEGATIVE_CACHE_TTL_MS old). Default: read Vault. */
  allowCachedMiss?: boolean;
}

/** Per-user credential store backed by Vault KV v2. */
export interface CredentialStore {
  /**
   * Read a credential. A cached credential is always served; a cached "not connected" miss is
   * served only when `allowCachedMiss` is set, otherwise the lookup reads Vault so an outage or a
   * credential written out of band is never masked by a stale miss.
   */
  get(userId: string, provider: string, opts?: GetOptions): Promise<Credential | undefined>;
  put(userId: string, provider: string, cred: Credential): Promise<void>;
  delete(userId: string, provider: string): Promise<void>;
  /** Drop the cache entry so the next read refetches (call on provider 401). */
  invalidate(userId: string, provider: string): void;
  getPending(userId: string, provider: string): Promise<PendingFlow | undefined>;
  putPending(userId: string, provider: string, flow: PendingFlow): Promise<void>;
  deletePending(userId: string, provider: string): Promise<void>;
}

/** Validate ids before any path is built. */
function checkIds(userId: string, provider: string): Provider {
  if (!ULID_RE.test(userId)) throw new Error('invalid user id');
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error('invalid provider');
  return provider as Provider;
}

const secretPath = (userId: string, provider: string, dir: string): string =>
  `users/${userId}/${dir}/${provider}`;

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

const isOk = (res: Response): boolean => res.status >= HTTP_OK_MIN && res.status <= HTTP_OK_MAX;

type Call = (kind: string, path: string, method: string, body?: object) => Promise<Response>;

function makeCall(opts: CredentialStoreOptions): Call {
  const doFetch = opts.fetch ?? fetch;
  const base = `${opts.addr.replace(/\/+$/, '')}/v1/${MOUNT}`;
  return (kind, path, method, body) =>
    doFetch(`${base}/${kind}/${path}`, {
      method,
      headers: {
        'X-Vault-Token': opts.token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(VAULT_TIMEOUT_MS),
    });
}

async function readSecret(call: Call, path: string): Promise<Record<string, unknown> | undefined> {
  const res = await call('data', path, 'GET');
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) return undefined;
  if (!isOk(res)) throw new Error(`vault read failed: HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { data?: Record<string, unknown> } } | null;
  return body?.data?.data ?? undefined;
}

async function writeSecret(call: Call, path: string, data: object): Promise<void> {
  const res = await call('data', path, 'POST', { data });
  if (!isOk(res)) throw new Error(`vault write failed: HTTP ${res.status}`);
}

async function removeSecret(call: Call, path: string): Promise<void> {
  const res = await call('metadata', path, 'DELETE');
  if (isOk(res)) return;
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) return;
  throw new Error(`vault delete failed: HTTP ${res.status}`);
}

function toCredential(data: Record<string, unknown> | undefined): Credential | undefined {
  if (data === undefined) return undefined;
  if (data.kind === 'api_key' && typeof data.apiKey === 'string' && data.apiKey !== '') {
    return data as unknown as Credential;
  }
  if (data.kind === 'subscription' && typeof data.accessToken === 'string') {
    return data as unknown as Credential;
  }
  return undefined;
}

function toPending(data: Record<string, unknown> | undefined): PendingFlow | undefined {
  if (typeof data?.verifier !== 'string' || typeof data.state !== 'string') return undefined;
  if (typeof data.expiresAt !== 'number') return undefined;
  return { verifier: data.verifier, state: data.state, expiresAt: data.expiresAt };
}

/** A cached lookup: the credential, or `cred: undefined` for a cached "not connected". */
interface CacheEntry {
  cred: Credential | undefined;
}

interface Cache {
  read(key: string): CacheEntry | undefined;
  write(key: string, cred: Credential | undefined): void;
  drop(key: string): void;
}

/** Bounded TTL cache of credentials and misses; evicts the oldest entry beyond CACHE_MAX_ENTRIES. */
function createCache(now: () => number): Cache {
  const map = new Map<string, { cred: Credential | undefined; expires: number }>();
  return {
    read(key) {
      const hit = map.get(key);
      return hit !== undefined && hit.expires > now() ? { cred: hit.cred } : undefined;
    },
    write(key, cred) {
      map.delete(key);
      const oldest = map.keys().next();
      if (map.size >= CACHE_MAX_ENTRIES && oldest.done !== true) map.delete(oldest.value);
      const ttl = cred === undefined ? NEGATIVE_CACHE_TTL_MS : CACHE_TTL_MS;
      map.set(key, { cred, expires: now() + ttl });
    },
    drop(key) {
      map.delete(key);
    },
  };
}

const cacheKey = (userId: string, provider: string): string => `${userId}/${provider}`;
const llmPath = (u: string, p: string): string => secretPath(u, checkIds(u, p), 'llm');
const pendingPath = (u: string, p: string): string => secretPath(u, checkIds(u, p), 'llm-pending');

type PendingApi = Pick<CredentialStore, 'getPending' | 'putPending' | 'deletePending'>;
type CredApi = Pick<CredentialStore, 'get' | 'put' | 'delete' | 'invalidate'>;

function pendingApi(call: Call): PendingApi {
  return {
    async getPending(userId, provider) {
      return toPending(await readSecret(call, pendingPath(userId, provider)));
    },
    async putPending(userId, provider, flow) {
      await writeSecret(call, pendingPath(userId, provider), flow);
    },
    async deletePending(userId, provider) {
      await removeSecret(call, pendingPath(userId, provider));
    },
  };
}

/** Store-wide generation, bumped on every invalidate/put/delete so an in-flight read cannot repopulate the cache after any mutation. */
function createGenerations(): { gen: () => number; bump: () => void } {
  let n = 0;
  return { gen: () => n, bump: () => void (n += 1) };
}

type Generations = ReturnType<typeof createGenerations>;

function cachedGet(call: Call, cache: Cache, { gen }: Generations): CredApi['get'] {
  return async (userId, provider, opts) => {
    const path = llmPath(userId, provider);
    const key = cacheKey(userId, provider);
    const hit = cache.read(key);
    // A cached miss is trusted only by callers that opt in: otherwise it could hide a Vault outage
    // (fail closed) or a credential written elsewhere (e.g. a subscription needing re-auth).
    if (hit !== undefined && (hit.cred !== undefined || opts?.allowCachedMiss === true)) {
      return hit.cred;
    }
    const before = gen();
    // readSecret throws on route-404s and Vault errors, so only genuine misses reach the cache.
    const cred = toCredential(await readSecret(call, path));
    if (gen() === before) cache.write(key, cred);
    return cred;
  };
}

/** Run a Vault write, bumping the generation before and after. */
async function mutate(bump: Generations['bump'], write: () => Promise<void>): Promise<void> {
  bump();
  await write();
  bump();
}

function credApi(call: Call, cache: Cache): CredApi {
  const gens = createGenerations();
  const bump = gens.bump;
  return {
    get: cachedGet(call, cache, gens),
    async put(userId, provider, cred) {
      const key = cacheKey(userId, provider);
      await mutate(bump, () => writeSecret(call, llmPath(userId, provider), cred));
      cache.write(key, cred);
    },
    async delete(userId, provider) {
      const key = cacheKey(userId, provider);
      await mutate(bump, () => removeSecret(call, llmPath(userId, provider)));
      cache.drop(key);
    },
    invalidate(userId, provider) {
      checkIds(userId, provider);
      bump();
      cache.drop(cacheKey(userId, provider));
    },
  };
}

/**
 * Create a per-user Vault KV v2 credential store with a bounded read cache.
 * @param opts - Vault address, token and optional fetch/clock.
 * @returns the credential store.
 */
export function createCredentialStore(opts: CredentialStoreOptions): CredentialStore {
  const call = makeCall(opts);
  const cache = createCache(opts.now ?? Date.now);
  return { ...credApi(call, cache), ...pendingApi(call) };
}
