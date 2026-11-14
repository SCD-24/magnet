import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { ProviderConnections } from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import { z } from 'zod';
import { MODEL_GATEWAY_CALLERS, PLATFORM } from './callers.js';
import {
  CREDENTIAL_HANDLES,
  DECISION_PROVIDERS,
  DEFAULT_ROUTE_DECISION_TIMEOUT_MS,
  DEFAULT_TYPESAFE_BASE_URL,
  PROVIDERS,
  isCredentialHandle,
  isDecisionProvider,
} from './config.js';
import type { Provider } from './config.js';
import { CACHED_MISS, isSubscriptionAvailable, loadDocuments } from './connected.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { Credential } from './vault.js';
import { AuthModeUnavailableError } from './vault-cas.js';
import { activeCredential } from './vault-document.js';
import type { ConnectionDocument } from './vault-document.js';

const KEY_HINT_LENGTH = 4;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;

const AuthModeSchema = z.enum(['api_key', 'subscription']);

type Impl = ServiceImpl<typeof ProviderConnections>;

/** Wire shape of platform.v1.ProviderConnection. */
interface ConnectionOut {
  provider: string;
  authKind: string;
  keyHint: string;
  connectedAt: string;
  status: string;
  hasApiKey?: boolean;
  hasSubscription?: boolean;
  authMode?: string;
}

function checkUser(userId: string): void {
  if (!isUserId(userId)) throw invalidArgument('user_id must be a ULID');
}

function checkProvider(provider: string): Provider {
  if (!(PROVIDERS as readonly string[]).includes(provider))
    throw invalidArgument('unknown provider');
  return provider as Provider;
}

/** Which names a handler accepts: model providers only, or also credential handles. */
type Names = 'none' | 'provider' | 'connection';

function checkName(name: string, names: Names): void {
  if (names === 'connection' && (isCredentialHandle(name) || isDecisionProvider(name))) return;
  checkProvider(name);
}

/** Map a stored credential to its non-secret wire form. */
function toConnection(provider: string, cred: Credential): ConnectionOut {
  const base = {
    provider,
    authKind: cred.kind,
    connectedAt: new Date(cred.connectedAt).toISOString(),
  };
  if (cred.kind === 'api_key') return { ...base, keyHint: cred.keyHint, status: 'active' };
  return { ...base, keyHint: cred.label, status: cred.status };
}

/** Guard a handler: platform-api only, then validate ids. */
function guarded<R extends { userId: string }, T>(names: Names, run: (r: R) => Promise<T>) {
  return async (req: R, ctx: HandlerContext): Promise<T> => {
    requireCaller(ctx, PLATFORM);
    checkUser(req.userId);
    if (names !== 'none') checkName((req as unknown as { provider: string }).provider, names);
    return run(req);
  };
}

/** 4xx (except 429) means the key was rejected; anything else means we could not tell. */
function verifyFailure(err: unknown): ConnectError {
  const status = (err as { status?: unknown } | null)?.status;
  const rejected =
    typeof status === 'number' &&
    status >= HTTP_CLIENT_ERROR_MIN &&
    status < HTTP_SERVER_ERROR_MIN &&
    status !== HTTP_RATE_LIMITED;
  if (rejected) return invalidArgument('invalid_api_key');
  return new ConnectError('provider unavailable', Code.Unavailable);
}

async function putHandleKey(
  deps: GenerateDeps,
  req: { userId: string; provider: string; apiKey: string },
) {
  const apiKey = req.apiKey.trim();
  if (apiKey === '') throw invalidArgument('invalid_api_key');
  // No provider verification: the key is only ever used by the egress proxy.
  await deps.store.putHandle(req.userId, req.provider, apiKey);
  deps.logger.info({ userId: req.userId, provider: req.provider }, 'api key connected');
  const connection = {
    provider: req.provider,
    authKind: 'api_key',
    keyHint: apiKey.slice(-KEY_HINT_LENGTH),
    connectedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    status: 'active',
  };
  return { connection };
}

/** Where and how a TypeSafe key is verified; defaults to the production URL and global fetch. */
export interface TypesafeOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Verify a TypeSafe key with GET /v1/models; a non-2xx reply throws `{status}` for verifyFailure. */
async function verifyTypesafe(opts: TypesafeOptions, apiKey: string): Promise<void> {
  const base = (opts.baseUrl ?? DEFAULT_TYPESAFE_BASE_URL).replace(/\/+$/, '');
  const res = await (opts.fetch ?? fetch)(`${base}/v1/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(DEFAULT_ROUTE_DECISION_TIMEOUT_MS),
  });
  if (!res.ok) throw Object.assign(new Error('typesafe verify failed'), { status: res.status });
}

/** Verify a key with the provider's adapter, or with TypeSafe for a decision provider. */
function verifyKey(deps: GenerateDeps, typesafe: TypesafeOptions, name: string, apiKey: string) {
  if (isDecisionProvider(name)) return verifyTypesafe(typesafe, apiKey);
  return deps.adapters[checkProvider(name)].verify({ kind: 'api_key', apiKey });
}

async function putApiKey(
  deps: GenerateDeps,
  req: { userId: string; provider: string; apiKey: string },
  typesafe: TypesafeOptions,
) {
  if (isCredentialHandle(req.provider)) return putHandleKey(deps, req);
  const provider = req.provider;
  const apiKey = req.apiKey.trim();
  if (apiKey === '') throw invalidArgument('invalid_api_key');
  await verifyKey(deps, typesafe, provider, apiKey).catch((e: unknown) => {
    throw verifyFailure(e);
  });
  const now = (deps.now ?? Date.now)();
  const cred: Credential = {
    kind: 'api_key',
    apiKey,
    keyHint: apiKey.slice(-KEY_HINT_LENGTH),
    connectedAt: now,
  };
  await deps.store.put(req.userId, provider, cred);
  deps.store.invalidate(req.userId, provider);
  deps.logger.info({ userId: req.userId, provider }, 'api key connected');
  return { connection: toConnection(provider, cred) };
}

/** Add the stored-credential flags and active mode to a row. */
function withModes(row: ConnectionOut, doc: ConnectionDocument): ConnectionOut {
  return {
    ...row,
    hasApiKey: doc.apiKey !== undefined,
    hasSubscription: doc.subscription !== undefined,
    authMode: doc.authMode,
  };
}

/** Rows for the credential handles the user has stored; a failed lookup omits that row. */
async function handleRows(deps: GenerateDeps, userId: string): Promise<ConnectionOut[]> {
  const rows: ConnectionOut[] = [];
  for (const handle of CREDENTIAL_HANDLES) {
    let info: Awaited<ReturnType<typeof deps.store.getHandleInfo>>;
    try {
      info = await deps.store.getHandleInfo(userId, handle);
    } catch (err) {
      // A creds-path failure must not fail the whole listing; omit the row (no secret material).
      const reason = err instanceof Error ? err.name : 'error';
      deps.logger.warn({ userId, handle, reason }, 'credential handle lookup failed');
      continue;
    }
    if (info === undefined) continue;
    rows.push({
      provider: handle,
      authKind: 'api_key',
      keyHint: info.keyHint,
      connectedAt: new Date(info.connectedAt).toISOString(),
      status: 'active',
    });
  }
  return rows;
}

/**
 * The stored document as the listing shows it. While a provider's subscription is unavailable
 * (anthropic with the flag off) its subscription part is hidden: the key alone, in mode api_key,
 * or nothing when no key is stored. Stored data is untouched.
 * @param provider - the provider.
 * @param doc - the stored document.
 * @param subscriptionProviders - providers whose subscription is available.
 * @returns the document to list, or undefined for no row.
 */
function listedDocument(
  provider: Provider,
  doc: ConnectionDocument,
  subscriptionProviders: readonly Provider[],
): ConnectionDocument | undefined {
  if (doc.subscription === undefined) return doc;
  if (isSubscriptionAvailable(provider, subscriptionProviders)) return doc;
  return doc.apiKey === undefined ? undefined : { apiKey: doc.apiKey, authMode: 'api_key' };
}

/** A row per stored provider connection: the stored part for the mode, never a fallback. */
async function providerRows(deps: GenerateDeps, userId: string): Promise<ConnectionOut[]> {
  const docs = await loadDocuments(deps, userId, PROVIDERS, CACHED_MISS);
  const rows: ConnectionOut[] = [];
  for (const [p, stored] of docs) {
    const doc = listedDocument(p, stored, deps.subscriptionProviders);
    const cred = activeCredential(doc);
    if (doc !== undefined && cred !== undefined) rows.push(withModes(toConnection(p, cred), doc));
  }
  return rows;
}

/** A row per stored decision-provider key (api_key only). */
async function decisionRows(deps: GenerateDeps, userId: string): Promise<ConnectionOut[]> {
  const rows: ConnectionOut[] = [];
  for (const name of DECISION_PROVIDERS) {
    const doc = await deps.store.getConnection(userId, name, CACHED_MISS);
    if (doc?.apiKey !== undefined) rows.push(withModes(toConnection(name, doc.apiKey), doc));
  }
  return rows;
}

async function listConnections(deps: GenerateDeps, userId: string) {
  const connections = await providerRows(deps, userId);
  connections.push(...(await decisionRows(deps, userId)));
  connections.push(...(await handleRows(deps, userId)));
  return { connections, subscriptionProviders: [...deps.subscriptionProviders] };
}

async function completeLink(
  deps: GenerateDeps,
  req: { userId: string; provider: string; code: string },
) {
  if (req.code.trim() === '') throw invalidArgument('invalid_code');
  const cred = await deps.oauth.complete(req.userId, req.provider, req.code);
  deps.logger.info({ userId: req.userId, provider: req.provider }, 'subscription connected');
  return { connection: toConnection(req.provider, cred) };
}

async function deleteConnection(deps: GenerateDeps, userId: string, provider: string) {
  if (isCredentialHandle(provider)) {
    await deps.store.deleteHandle(userId, provider);
    deps.logger.info({ userId, provider }, 'connection deleted');
    return {};
  }
  await deps.store.delete(userId, provider);
  deps.store.invalidate(userId, provider);
  deps.logger.info({ userId, provider }, 'connection deleted');
  return {};
}

/**
 * Switch the credential a provider uses. Refuses a mode whose credential is not stored, and
 * anthropic subscription while the subscription flag is off.
 * @param deps - gateway dependencies.
 * @param req - user id, provider and requested auth mode.
 * @returns an empty response.
 */
async function setAuthMode(
  deps: GenerateDeps,
  req: { userId: string; provider: string; authMode: string },
) {
  const parsed = AuthModeSchema.safeParse(req.authMode);
  if (!parsed.success) throw invalidArgument('auth_mode must be api_key or subscription');
  const authMode = parsed.data;
  const provider = checkProvider(req.provider);
  const blocked = authMode === 'subscription' && provider === 'anthropic';
  if (blocked && !deps.subscriptionProviders.includes(provider))
    throw new ConnectError('subscription unavailable', Code.FailedPrecondition);
  await deps.store.setAuthMode(req.userId, provider, authMode).catch((e: unknown) => {
    if (e instanceof AuthModeUnavailableError)
      throw new ConnectError(e.message, Code.FailedPrecondition);
    throw e;
  });
  deps.store.invalidate(req.userId, provider);
  deps.logger.info({ userId: req.userId, provider, authMode }, 'auth mode changed');
  return {};
}

/** Which of the requested handles the user has stored; metadata-only, never any secret. */
async function hasCredentials(deps: GenerateDeps, req: { userId: string; handles: string[] }) {
  for (const h of req.handles) if (!isCredentialHandle(h)) throw invalidArgument('unknown handle');
  const handles = [...new Set(req.handles)];
  const flags = await Promise.all(handles.map((h) => deps.store.hasHandle(req.userId, h)));
  return { present: handles.filter((_, i) => flags[i] === true) };
}

/**
 * Build the ProviderConnections handlers. Every RPC except HasCredentials is limited to the
 * platform-api caller; HasCredentials is limited to agent-runtime. No response ever carries
 * secret material.
 * @param deps - gateway dependencies.
 * @param typesafe - TypeSafe key verification target (defaults to production).
 * @returns the service implementation.
 */
export function createProviderConnections(
  deps: GenerateDeps,
  typesafe: TypesafeOptions = {},
): Impl {
  const hasAllowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers }.hasCredentials;
  return {
    listConnections: guarded('none', (r) => listConnections(deps, r.userId)),
    putApiKey: guarded('connection', (r) => putApiKey(deps, r, typesafe)),
    startSubscriptionLink: guarded('provider', async (r) => ({
      authorizeUrl: await deps.oauth.start(r.userId, r.provider),
    })),
    completeSubscriptionLink: guarded('provider', (r) => completeLink(deps, r)),
    deleteConnection: guarded('connection', (r) => deleteConnection(deps, r.userId, r.provider)),
    setAuthMode: guarded('provider', (r) => setAuthMode(deps, r)),
    hasCredentials: async (req, ctx) => {
      requireCaller(ctx, hasAllowed);
      checkUser(req.userId);
      return hasCredentials(deps, req);
    },
  };
}
