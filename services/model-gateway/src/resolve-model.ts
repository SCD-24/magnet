import { Code, ConnectError } from '@connectrpc/connect';
import { ModelResolveStatus, ModelSource } from '@magnet/guard-proto';
import type { GenerateRequest, ResolveModelRequest } from '@magnet/guard-proto';
import { PROVIDERS } from './config.js';
import type { Provider } from './config.js';
import { loadConnections, providersFor, resolveModel } from './connected.js';
import type { Connected } from './connected.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';

export interface ResolveModelOut {
  provider: string;
  model: string;
  source: ModelSource;
  status: ModelResolveStatus;
}

function unusableStatus(provider: Provider, connected: Connected): ModelResolveStatus | undefined {
  const cred = connected.get(provider);
  if (cred === undefined) return ModelResolveStatus.PROVIDER_NOT_CONNECTED;
  if (cred.kind === 'subscription' && cred.status !== 'active') {
    return ModelResolveStatus.PROVIDER_NEEDS_REAUTH;
  }
  return undefined;
}

function statusOf(
  err: unknown,
  provider: string,
  connected: Connected,
): ModelResolveStatus | undefined {
  const e = ConnectError.from(err);
  if (e.code === Code.FailedPrecondition) {
    if (e.rawMessage === 'provider_not_connected') return ModelResolveStatus.PROVIDER_NOT_CONNECTED;
    if (e.rawMessage === 'provider_needs_reauth') return ModelResolveStatus.PROVIDER_NEEDS_REAUTH;
    return undefined;
  }
  if (e.code !== Code.PermissionDenied) return undefined;
  const unusable = unusableStatus(provider as Provider, connected);
  return unusable ?? ModelResolveStatus.MODEL_NOT_ALLOWED;
}

export function createResolveModel(deps: GenerateDeps) {
  return async (req: ResolveModelRequest): Promise<ResolveModelOut> => {
    if (!isUserId(req.userId)) {
      throw new ConnectError('user_id must be a ULID', Code.InvalidArgument);
    }
    const { provider, model } = req;
    const override = provider !== '' && model !== '';
    if (!override && (provider !== '' || model !== '')) {
      throw new ConnectError('provider and model must be set together', Code.InvalidArgument);
    }
    const source = override ? ModelSource.AGENT_OVERRIDE : ModelSource.CLASS_DEFAULT;
    if (override && !(PROVIDERS as readonly string[]).includes(provider)) {
      return { provider, model, source, status: ModelResolveStatus.MODEL_NOT_ALLOWED };
    }
    const connected = await loadConnections(deps, req.userId, providersFor(req));
    return resolveOutcome(req, source, connected, deps);
  };
}

async function resolveOutcome(
  req: ResolveModelRequest,
  source: ModelSource,
  connected: Connected,
  deps: GenerateDeps,
): Promise<ResolveModelOut> {
  const { userId, provider, model, taskClass } = req;
  try {
    const ref = await resolveModel(
      { userId, provider, model, taskClass } as GenerateRequest,
      connected,
      deps,
    );
    return { provider: ref.provider, model: ref.model, source, status: ModelResolveStatus.OK };
  } catch (err) {
    const status = statusOf(err, provider, connected);
    if (status === undefined) throw err;
    return { provider, model, source, status };
  }
}
