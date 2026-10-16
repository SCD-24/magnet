import { Code, ConnectError } from '@connectrpc/connect';
import type { GenerateRequest } from '@magnet/guard-proto';
import { TaskClass } from '@magnet/guard-proto';
import { PROVIDERS, modelKey } from './config.js';
import type { ModelRef, Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import type { Credential, CredentialStore } from './vault.js';

/** A user's stored credentials by provider. */
export type Connected = Map<Provider, Credential>;

const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);
const failed = (msg: string): ConnectError => new ConnectError(msg, Code.FailedPrecondition);

async function fetchOne(
  store: CredentialStore,
  logger: GenerateDeps['logger'],
  userId: string,
  provider: Provider,
): Promise<Credential | undefined> {
  try {
    return await store.get(userId, provider);
  } catch {
    logger.warn({ provider }, 'vault unavailable');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

/**
 * Load every credential the user has stored. `userId` must already be validated as a ULID.
 * @param store - credential store.
 * @param logger - logger (provider names only).
 * @param userId - owner.
 * @returns the credentials by provider.
 * @throws ConnectError Unavailable when Vault fails.
 */
export async function loadConnections(
  store: CredentialStore,
  logger: GenerateDeps['logger'],
  userId: string,
): Promise<Connected> {
  const entries = await Promise.all(
    PROVIDERS.map(async (p) => [p, await fetchOne(store, logger, userId, p)] as const),
  );
  const out: Connected = new Map();
  for (const [p, cred] of entries) if (cred !== undefined) out.set(p, cred);
  return out;
}

/** True when the provider is connected and not awaiting re-authentication. */
export function isUsable(connected: Connected, provider: Provider): boolean {
  const cred = connected.get(provider);
  if (cred === undefined) return false;
  return cred.kind === 'api_key' || cred.status === 'active';
}

/** First ref in the list whose provider is usable. */
export function firstConnected(list: ModelRef[], connected: Connected): ModelRef | undefined {
  return list.find((r) => isUsable(connected, r.provider));
}

function requireUsable(ref: ModelRef, connected: Connected): void {
  const cred = connected.get(ref.provider);
  if (cred === undefined) throw failed('provider_not_connected');
  if (!isUsable(connected, ref.provider)) throw failed('provider_needs_reauth');
}

async function explicitModel(
  provider: string,
  model: string,
  connected: Connected,
  deps: Pick<GenerateDeps, 'defaults' | 'allowlist' | 'catalog'>,
): Promise<ModelRef> {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw invalid('unknown provider');
  const ref: ModelRef = { provider: provider as Provider, model };
  const key = modelKey(ref);
  const isDefault = [...deps.defaults.frontier, ...deps.defaults.cheap].some(
    (d) => modelKey(d) === key,
  );
  if (isDefault || deps.allowlist.has(key)) return ref;
  const cred = connected.get(ref.provider);
  if (
    cred !== undefined &&
    isUsable(connected, ref.provider) &&
    deps.catalog !== undefined &&
    (await deps.catalog.has(ref.provider, cred, model))
  ) {
    return ref;
  }
  throw new ConnectError('model not allowed', Code.PermissionDenied);
}

function classDefault(
  taskClass: TaskClass,
  connected: Connected,
  defaults: GenerateDeps['defaults'],
): ModelRef {
  let list: ModelRef[];
  if (taskClass === TaskClass.COORDINATOR) list = defaults.frontier;
  else if (taskClass === TaskClass.TRIAGE) list = defaults.cheap;
  else throw invalid('task_class must be COORDINATOR or TRIAGE');
  const hit = firstConnected(list, connected);
  if (hit !== undefined) return hit;
  const needsReauth = list.some((r) => {
    const cred = connected.get(r.provider);
    return cred?.kind === 'subscription' && cred.status === 'needs_reauth';
  });
  throw failed(needsReauth ? 'provider_needs_reauth' : 'provider_not_connected');
}

/**
 * Pick the provider and model: an explicit pair (default, allowlisted or in the user's provider
 * catalogue) whose provider the user connected,
 * else the first connected entry of the task-class list.
 * @param req - the request.
 * @param connected - the requesting user's credentials.
 * @param deps - defaults and allowlist.
 * @returns the resolved model reference.
 */
export async function resolveModel(
  req: GenerateRequest,
  connected: Connected,
  deps: Pick<GenerateDeps, 'defaults' | 'allowlist' | 'catalog'>,
): Promise<ModelRef> {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider !== '' && model !== '') {
    const ref = await explicitModel(provider, model, connected, deps);
    requireUsable(ref, connected);
    return ref;
  }
  if (provider !== '' || model !== '') throw invalid('provider and model must be set together');
  return classDefault(req.taskClass, connected, deps.defaults);
}
