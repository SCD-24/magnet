import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { ProviderConnections } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import { MODEL_GATEWAY_CALLERS, PLATFORM } from './callers.js';
import { CREDENTIAL_HANDLES, PROVIDERS, isCredentialHandle } from './config.js';
import type { Provider } from './config.js';
import { loadConnections } from './connected.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { Credential } from './vault.js';

const KEY_HINT_LENGTH = 4;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;

type Impl = ServiceImpl<typeof ProviderConnections>;

/** Wire shape of platform.v1.ProviderConnection. */
interface ConnectionOut {
  provider: string;
  authKind: string;
  keyHint: string;
  connectedAt: string;
  status: string;
}

const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);

function checkUser(userId: string): void {
  if (!isUserId(userId)) throw invalid('user_id must be a ULID');
}

function checkProvider(provider: string): Provider {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw invalid('unknown provider');
  return provider as Provider;
}

/** Which names a handler accepts: model providers only, or also credential handles. */
type Names = 'none' | 'provider' | 'connection';

function checkName(name: string, names: Names): void {
  if (names === 'connection' && isCredentialHandle(name)) return;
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
  if (rejected) return invalid('invalid_api_key');
  return new ConnectError('provider unavailable', Code.Unavailable);
}

async function putHandleKey(
  deps: GenerateDeps,
  req: { userId: string; provider: string; apiKey: string },
) {
  const apiKey = req.apiKey.trim();
  if (apiKey === '') throw invalid('invalid_api_key');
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

async function putApiKey(
  deps: GenerateDeps,
  req: { userId: string; provider: string; apiKey: string },
) {
  if (isCredentialHandle(req.provider)) return putHandleKey(deps, req);
  const provider = checkProvider(req.provider);
  const apiKey = req.apiKey.trim();
  if (apiKey === '') throw invalid('invalid_api_key');
  await deps.adapters[provider].verify({ kind: 'api_key', apiKey }).catch((e: unknown) => {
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

async function listConnections(deps: GenerateDeps, userId: string) {
  // A status listing may show a miss up to NEGATIVE_CACHE_TTL_MS old; run steps never do.
  const connected = await loadConnections(deps.store, deps.logger, userId, PROVIDERS, {
    allowCachedMiss: true,
  });
  const connections: ConnectionOut[] = [...connected].map(([p, cred]) => toConnection(p, cred));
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
    connections.push({
      provider: handle,
      authKind: 'api_key',
      keyHint: info.keyHint,
      connectedAt: new Date(info.connectedAt).toISOString(),
      status: 'active',
    });
  }
  return { connections, subscriptionProviders: [...deps.subscriptionProviders] };
}

async function completeLink(
  deps: GenerateDeps,
  req: { userId: string; provider: string; code: string },
) {
  if (req.code.trim() === '') throw invalid('invalid_code');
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

/** Which of the requested handles the user has stored; metadata-only, never any secret. */
async function hasCredentials(deps: GenerateDeps, req: { userId: string; handles: string[] }) {
  for (const h of req.handles) if (!isCredentialHandle(h)) throw invalid('unknown handle');
  const handles = [...new Set(req.handles)];
  const flags = await Promise.all(handles.map((h) => deps.store.hasHandle(req.userId, h)));
  return { present: handles.filter((_, i) => flags[i] === true) };
}

/**
 * Build the ProviderConnections handlers. Every RPC except HasCredentials is limited to the
 * platform-api caller; HasCredentials is limited to agent-runtime. No response ever carries
 * secret material.
 * @param deps - gateway dependencies.
 * @returns the service implementation.
 */
export function createProviderConnections(deps: GenerateDeps): Impl {
  const hasAllowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers }.hasCredentials;
  return {
    listConnections: guarded('none', (r) => listConnections(deps, r.userId)),
    putApiKey: guarded('connection', (r) => putApiKey(deps, r)),
    startSubscriptionLink: guarded('provider', async (r) => ({
      authorizeUrl: await deps.oauth.start(r.userId, r.provider),
    })),
    completeSubscriptionLink: guarded('provider', (r) => completeLink(deps, r)),
    deleteConnection: guarded('connection', (r) => deleteConnection(deps, r.userId, r.provider)),
    hasCredentials: async (req, ctx) => {
      requireCaller(ctx, hasAllowed);
      checkUser(req.userId);
      return hasCredentials(deps, req);
    },
  };
}
