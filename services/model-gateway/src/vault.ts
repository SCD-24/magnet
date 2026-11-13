import { CREDENTIAL_HANDLES, PROVIDERS } from './config.js';
import { isUserId } from './deps.js';
import type { CredentialHandle, Provider } from './config.js';
import { casUpdate, markReauth, putPart, withMode } from './vault-cas.js';
import type { Call, DocumentChange, ReauthMarker } from './vault-cas.js';
import { activeCredential, toDocument } from './vault-document.js';
import type { AuthMode, ConnectionDocument } from './vault-document.js';
import { createPresenceCache, isLive } from './vault-presence.js';
import type { KvMeta } from './vault-presence.js';

/** How long a fetched credential is cached. */
export const CACHE_TTL_MS = 300_000;
/** How long a "not connected" lookup is cached; a connect made on another replica is visible within this. */
export const NEGATIVE_CACHE_TTL_MS = 30_000;
export { PRESENCE_CACHE_TTL_MS } from './vault-presence.js';
/** Characters of a handle key kept as the non-secret hint. */
const HANDLE_HINT_LENGTH = 4;
/** Header the egress proxy sets per handle (services/egress-proxy credentials). */
const HANDLE_HEADERS: Record<CredentialHandle, string> = { 'web-search': 'X-Subscription-Token' };
/** Max cached (user, provider) entries, hits and misses together; the oldest entry is evicted beyond this. */
export const CACHE_MAX_ENTRIES = 1_000;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_NOT_FOUND = 404;
const MOUNT = 'secret';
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

/** Non-secret facts about a stored handle credential. */
export interface HandleInfo {
  keyHint: string;
  connectedAt: number;
}

/** Per-user credential store backed by Vault KV v2. */
export interface CredentialStore extends ReauthMarker {
  /**
   * Read a credential. A cached credential is always served; a cached "not connected" miss is
   * served only when `allowCachedMiss` is set, otherwise the lookup reads Vault so an outage or a
   * credential written out of band is never masked by a stale miss.
   */
  get(userId: string, provider: string, opts?: GetOptions): Promise<Credential | undefined>;
  /** Read the whole stored connection (both parts and the mode); cached like `get`. */
  getConnection(u: string, p: string, opts?: GetOptions): Promise<ConnectionDocument | undefined>;
  /** Store `cred` as its kind's part; the other part and the mode are kept (re-read from Vault). */
  put(userId: string, provider: string, cred: Credential): Promise<void>;
  /** Change only the mode; AuthModeUnavailableError when the document or that part is missing. */
  setAuthMode(userId: string, provider: string, authMode: AuthMode): Promise<void>;
  delete(userId: string, provider: string): Promise<void>;
  /** Drop the cache entry so the next read refetches (call on provider 401). */
  invalidate(userId: string, provider: string): void;
  getPending(userId: string, provider: string): Promise<PendingFlow | undefined>;
  putPending(userId: string, provider: string, flow: PendingFlow): Promise<void>;
  deletePending(userId: string, provider: string): Promise<void>;
  /** Write `users/<uid>/creds/<handle>` as `{header, value}` (egress-proxy format); never under llm/. */
  putHandle(userId: string, handle: string, apiKey: string): Promise<void>;
  /** Non-secret info (key hint, connect time) for a stored handle credential. */
  getHandleInfo(userId: string, handle: string): Promise<HandleInfo | undefined>;
  /** Remove every version and the metadata of a handle credential and drop its presence cache. */
  deleteHandle(userId: string, handle: string): Promise<void>;
  /** Whether a live current version exists; reads KV metadata only, cached PRESENCE_CACHE_TTL_MS. */
  hasHandle(userId: string, handle: string): Promise<boolean>;
}

/** User secrets: `creds/<handle>` = {header, value, host} plus a host index; delete removes both. */
export interface UserSecretStore {
  getHostHandle(userId: string, host: string): Promise<string | undefined>;
  putUserSecret(u: string, h: string, host: string, rec: Record<string, string>): Promise<void>;
  deleteUserSecret(userId: string, handle: string): Promise<void>;
}
export type GatewayStore = CredentialStore & UserSecretStore;

/** Validate ids before any path is built. */
function checkIds(userId: string, provider: string): Provider {
  if (!isUserId(userId)) throw new Error('invalid user id');
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw new Error('invalid provider');
  return provider as Provider;
}

function checkHandle(userId: string, handle: string): CredentialHandle {
  if (!isUserId(userId)) throw new Error('invalid user id');
  if (!(CREDENTIAL_HANDLES as readonly string[]).includes(handle))
    throw new Error('invalid handle');
  return handle as CredentialHandle;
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

function toPending(data: Record<string, unknown> | undefined): PendingFlow | undefined {
  if (typeof data?.verifier !== 'string' || typeof data.state !== 'string') return undefined;
  if (typeof data.expiresAt !== 'number') return undefined;
  return { verifier: data.verifier, state: data.state, expiresAt: data.expiresAt };
}

/** A cached lookup: the document, or `cred: undefined` for a cached "not connected". */
interface CacheEntry {
  cred: ConnectionDocument | undefined;
}

interface Cache {
  read(key: string): CacheEntry | undefined;
  write(key: string, cred: ConnectionDocument | undefined): void;
  drop(key: string): void;
}

/** Bounded TTL cache of credentials and misses; evicts the oldest entry beyond CACHE_MAX_ENTRIES. */
function createCache(now: () => number): Cache {
  const map = new Map<string, { cred: ConnectionDocument | undefined; expires: number }>();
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
type CredApi = Omit<CredentialStore, keyof PendingApi | keyof HandleApi>;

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

function cachedGet(call: Call, cache: Cache, { gen }: Generations): CredApi['getConnection'] {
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
    const cred = toDocument(await readSecret(call, path));
    if (gen() === before) cache.write(key, cred);
    return cred;
  };
}

/** Run a Vault write between generation bumps; `drop` runs even if it fails (it may have applied). */
async function mutate<T>(bump: () => void, write: () => Promise<T>, drop: () => void): Promise<T> {
  bump();
  try {
    return await write();
  } finally {
    bump();
    drop();
  }
}

function credApi(call: Call, cache: Cache): CredApi {
  const gens = createGenerations();
  const bump = gens.bump;
  const getConnection = cachedGet(call, cache, gens);
  const drop = (u: string, p: string) => (): void => cache.drop(cacheKey(u, p));
  const update = async (u: string, p: string, change: DocumentChange): Promise<void> => {
    const doc = await mutate(bump, () => casUpdate(call, llmPath(u, p), change), drop(u, p));
    cache.write(cacheKey(u, p), doc);
  };
  return {
    get: async (u, p, opts) => activeCredential(await getConnection(u, p, opts)),
    getConnection,
    put: (u, p, cred) => update(u, p, putPart(cred)),
    setAuthMode: (u, p, authMode) => update(u, p, withMode(authMode)),
    markNeedsReauth: (u, p, accessToken) => update(u, p, markReauth(accessToken)),
    delete: (u, p) => mutate(bump, () => removeSecret(call, llmPath(u, p)), drop(u, p)),
    invalidate(userId, provider) {
      checkIds(userId, provider);
      bump();
      cache.drop(cacheKey(userId, provider));
    },
  };
}

async function readHandleInfo(call: Call, path: string): Promise<HandleInfo | undefined> {
  const res = await call('data', path, 'GET');
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) return undefined;
  if (!isOk(res)) throw new Error(`vault read failed: HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { data?: { value?: unknown }; metadata?: { created_time?: unknown } };
  } | null;
  const value = body?.data?.data?.value;
  if (typeof value !== 'string' || value === '') return undefined;
  const created = Date.parse(String(body?.data?.metadata?.created_time ?? ''));
  const connectedAt = Number.isFinite(created) ? created : 0;
  return { keyHint: value.slice(-HANDLE_HINT_LENGTH), connectedAt };
}

/** Presence from KV metadata only: the secret data is never read for a presence check. */
async function readPresence(call: Call, path: string, nowMs: number): Promise<boolean> {
  const res = await call('metadata', path, 'GET');
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) return false;
  if (!isOk(res)) throw new Error(`vault metadata read failed: HTTP ${res.status}`);
  return isLive((await res.json().catch(() => undefined)) as KvMeta | undefined, nowMs);
}

/** Validated [secret path, cache key, handle] for a user's handle credential. */
function handleRef(u: string, handle: string): [string, string, CredentialHandle] {
  const h = checkHandle(u, handle);
  return [secretPath(u, h, 'creds'), cacheKey(u, h), h];
}

function handleApi(call: Call, now: () => number): HandleApi {
  const gens = createGenerations();
  const presence = createPresenceCache(now, CACHE_MAX_ENTRIES);
  const drop = (key: string) => (): void => void presence.drop(key);
  return {
    async putHandle(userId, handle, apiKey) {
      const [path, key, h] = handleRef(userId, handle);
      const data = { header: HANDLE_HEADERS[h], value: apiKey };
      await mutate(gens.bump, () => writeSecret(call, path, data), drop(key));
    },
    getHandleInfo: (userId, handle) => readHandleInfo(call, handleRef(userId, handle)[0]),
    async deleteHandle(userId, handle) {
      const [path, key] = handleRef(userId, handle);
      await mutate(gens.bump, () => removeSecret(call, path), drop(key));
    },
    async hasHandle(userId, handle) {
      const [path, key] = handleRef(userId, handle);
      return presence.load(key, gens.gen, () => readPresence(call, path, now()));
    },
  };
}

/** Vault path for a user secret record or host index; the segment is validated first. */
function userPath(userId: string, dir: 'creds' | 'hosts', segment: string): string {
  if (!isUserId(userId) || !/^[a-z0-9][a-z0-9.-]*$/.test(segment)) throw new Error('invalid ref');
  return secretPath(userId, segment, dir);
}

function userSecretApi(call: Call): UserSecretStore {
  return {
    async getHostHandle(userId, host) {
      const handle = (await readSecret(call, userPath(userId, 'hosts', host)))?.handle;
      return typeof handle === 'string' ? handle : undefined;
    },
    async putUserSecret(userId, handle, host, inject) {
      await writeSecret(call, userPath(userId, 'creds', handle), { ...inject, host });
      await writeSecret(call, userPath(userId, 'hosts', host), { handle });
    },
    async deleteUserSecret(userId, handle) {
      const credPath = userPath(userId, 'creds', handle);
      const host = (await readSecret(call, credPath))?.host;
      const hostPath = typeof host === 'string' ? userPath(userId, 'hosts', host) : undefined;
      if (hostPath && (await readSecret(call, hostPath))?.handle === handle) {
        await removeSecret(call, hostPath);
      }
      await removeSecret(call, credPath);
    },
  };
}

type HandleApi = Pick<
  CredentialStore,
  'putHandle' | 'getHandleInfo' | 'deleteHandle' | 'hasHandle'
>;

/**
 * Create a per-user Vault KV v2 credential store with a bounded read cache.
 * @param opts - Vault address, token and optional fetch/clock.
 * @returns the credential store.
 */
export function createCredentialStore(opts: CredentialStoreOptions): GatewayStore {
  const call = makeCall(opts);
  const now = opts.now ?? Date.now;
  const cache = createCache(now);
  const rest = { ...handleApi(call, now), ...userSecretApi(call) };
  return { ...credApi(call, cache), ...pendingApi(call), ...rest };
}
