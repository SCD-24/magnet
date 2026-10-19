import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { ProviderConnections } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import { PLATFORM } from './callers.js';
import { PROVIDERS } from './config.js';
import type { Provider } from './config.js';
import { loadConnections } from './connected.js';
import { isUlid } from './deps.js';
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
  if (!isUlid(userId)) throw invalid('user_id must be a ULID');
}

function checkProvider(provider: string): Provider {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw invalid('unknown provider');
  return provider as Provider;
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
function guarded<R extends { userId: string }, T>(
  withProvider: boolean,
  run: (r: R) => Promise<T>,
) {
  return async (req: R, ctx: HandlerContext): Promise<T> => {
    requireCaller(ctx, PLATFORM);
    checkUser(req.userId);
    if (withProvider) checkProvider((req as unknown as { provider: string }).provider);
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

async function putApiKey(
  deps: GenerateDeps,
  req: { userId: string; provider: string; apiKey: string },
) {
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
  const connections = [...connected].map(([p, cred]) => toConnection(p, cred));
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
  await deps.store.delete(userId, provider);
  deps.store.invalidate(userId, provider);
  deps.logger.info({ userId, provider }, 'connection deleted');
  return {};
}

/**
 * Build the ProviderConnections handlers. Every RPC is limited to the platform-api caller.
 * No response ever carries secret material.
 * @param deps - gateway dependencies.
 * @returns the service implementation.
 */
export function createProviderConnections(deps: GenerateDeps): Impl {
  return {
    listConnections: guarded(false, (r) => listConnections(deps, r.userId)),
    putApiKey: guarded(true, (r) => putApiKey(deps, r)),
    startSubscriptionLink: guarded(true, async (r) => ({
      authorizeUrl: await deps.oauth.start(r.userId, r.provider),
    })),
    completeSubscriptionLink: guarded(true, (r) => completeLink(deps, r)),
    deleteConnection: guarded(true, (r) => deleteConnection(deps, r.userId, r.provider)),
  };
}
