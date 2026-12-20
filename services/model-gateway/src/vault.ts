import { CREDENTIAL_HANDLES, isStoredProvider } from './config.js';
import { isUserId } from './deps.js';
import type { CredentialHandle, Provider } from './config.js';
import { casUpdate, markReauth, putPart, withMode } from './vault-cas.js';
import type { Call, DocumentChange, ReauthMarker } from './vault-cas.js';
import { activeCredential, toDocument } from './vault-document.js';
import type { AuthMode, ConnectionDocument } from './vault-document.js';
import { userSecretApi } from './vault-hosts.js';
import type { HostRoute, UserSecretStore } from './vault-hosts.js';
import { createPresenceCache, isLive } from './vault-presence.js';
import type { KvMeta } from './vault-presence.js';

export const CACHE_TTL_MS = 300_000;
export const NEGATIVE_CACHE_TTL_MS = 30_000;
export { PRESENCE_CACHE_TTL_MS } from './vault-presence.js';
const HANDLE_HINT_LENGTH = 4;
const HANDLE_HEADERS: Record<CredentialHandle, string> = { 'web-search': 'X-Subscription-Token' };
export const CACHE_MAX_ENTRIES = 1_000;

const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_NOT_FOUND = 404;
const MOUNT = 'secret';
export const VAULT_TIMEOUT_MS = 5_000;

export class VaultKeyNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultKeyNotFoundError';
  }
}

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

export interface PendingFlow {
  verifier: string;
  state: string;
  expiresAt: number;
}

export interface CredentialStoreOptions {
  addr: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface GetOptions {
  allowCachedMiss?: boolean;
}

export interface HandleInfo {
  keyHint: string;
  connectedAt: number;
}

export interface CredentialStore extends ReauthMarker {
  get(userId: string, provider: string, opts?: GetOptions): Promise<Credential | undefined>;
  getConnection(u: string, p: string, opts?: GetOptions): Promise<ConnectionDocument | undefined>;
  put(userId: string, provider: string, cred: Credential): Promise<void>;
  setAuthMode(userId: string, provider: string, authMode: AuthMode): Promise<void>;
  delete(userId: string, provider: string): Promise<void>;
  invalidate(userId: string, provider: string): void;
  getPending(userId: string, provider: string): Promise<PendingFlow | undefined>;
  putPending(userId: string, provider: string, flow: PendingFlow): Promise<void>;
  deletePending(userId: string, provider: string): Promise<void>;
  putHandle(userId: string, handle: string, apiKey: string): Promise<void>;
  getHandleInfo(userId: string, handle: string): Promise<HandleInfo | undefined>;
  deleteHandle(userId: string, handle: string): Promise<void>;
  hasHandle(userId: string, handle: string): Promise<boolean>;
}

export type { HostRoute, UserSecretStore };
export type GatewayStore = CredentialStore & UserSecretStore;

function checkIds(userId: string, provider: string): Provider {
  if (!isUserId(userId)) throw new Error('invalid user id');
  if (!isStoredProvider(provider)) throw new Error('invalid provider');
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

async function isSecretNotFound(res: Response): Promise<boolean> {
  const body = (await res.json().catch(() => undefined)) as { errors?: unknown } | undefined;
  if (body === undefined || body === null || typeof body !== 'object') return false;
  const { errors } = body;
  return errors === undefined || (Array.isArray(errors) && errors.length === 0);
}

const isOk = (res: Response): boolean => res.status >= HTTP_OK_MIN && res.status <= HTTP_OK_MAX;

function withDeadline(cancel: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(VAULT_TIMEOUT_MS);
  return cancel === undefined ? deadline : AbortSignal.any([deadline, cancel]);
}

function makeCall(opts: CredentialStoreOptions): Call {
  const doFetch = opts.fetch ?? fetch;
  const base = `${opts.addr.replace(/\/+$/, '')}/v1/${MOUNT}`;
  return (kind, path, method, body, cancel) =>
    doFetch(`${base}/${kind}/${path}`, {
      method,
      headers: {
        'X-Vault-Token': opts.token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: withDeadline(cancel),
      redirect: 'error',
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

interface CacheEntry {
  cred: ConnectionDocument | undefined;
}

interface Cache {
  read(key: string): CacheEntry | undefined;
  write(key: string, cred: ConnectionDocument | undefined): void;
  drop(key: string): void;
}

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
    if (hit !== undefined && (hit.cred !== undefined || opts?.allowCachedMiss === true)) {
      return hit.cred;
    }
    const before = gen();
    const cred = toDocument(await readSecret(call, path));
    if (gen() === before) cache.write(key, cred);
    return cred;
  };
}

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

async function readPresence(call: Call, path: string, nowMs: number): Promise<boolean> {
  const res = await call('metadata', path, 'GET');
  if (res.status === HTTP_NOT_FOUND && (await isSecretNotFound(res))) return false;
  if (!isOk(res)) throw new Error(`vault metadata read failed: HTTP ${res.status}`);
  return isLive((await res.json().catch(() => undefined)) as KvMeta | undefined, nowMs);
}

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

type HandleApi = Pick<
  CredentialStore,
  'putHandle' | 'getHandleInfo' | 'deleteHandle' | 'hasHandle'
>;

export function createCredentialStore(opts: CredentialStoreOptions): GatewayStore {
  const call = makeCall(opts);
  const now = opts.now ?? Date.now;
  const cache = createCache(now);
  const rest = {
    ...handleApi(call, now),
    ...userSecretApi(call, { readSecret, removeSecret, secretPath }),
  };
  return { ...credApi(call, cache), ...pendingApi(call), ...rest };
}
