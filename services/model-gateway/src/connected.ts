import { Code, ConnectError } from '@connectrpc/connect';
import type { GenerateRequest } from '@magnet/guard-proto';
import { TaskClass } from '@magnet/guard-proto';
import { PROVIDERS, modelKey } from './config.js';
import type { ModelRef, Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import type { Credential, CredentialStore, GetOptions } from './vault.js';

/** A user's stored credentials by provider. */
export type Connected = Map<Provider, Credential>;

const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);
const failed = (msg: string): ConnectError => new ConnectError(msg, Code.FailedPrecondition);

async function fetchOne(
  store: CredentialStore,
  logger: GenerateDeps['logger'],
  userId: string,
  provider: Provider,
  opts: GetOptions,
): Promise<Credential | undefined> {
  try {
    return await store.get(userId, provider, opts);
  } catch {
    logger.warn({ provider }, 'vault unavailable');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

/**
 * The providers whose credentials a request needs: only the pinned provider for an explicit
 * pair, none for an unusable pair (it is rejected without Vault), else every provider.
 * @param req - the request's provider and model.
 * @returns the providers to load.
 */
export function providersFor(req: { provider?: string; model?: string }): readonly Provider[] {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider === '' && model === '') return PROVIDERS;
  if (provider === '' || model === '') return [];
  return (PROVIDERS as readonly string[]).includes(provider) ? [provider as Provider] : [];
}

/**
 * Load the credentials the user has stored for the given providers (default: every provider).
 * `userId` must already be validated as a ULID.
 * @param store - credential store.
 * @param logger - logger (provider names only).
 * @param userId - owner.
 * @param providers - providers to load; each costs one store read.
 * @param opts - `allowCachedMiss` accepts a briefly cached "not connected"; by default a miss is
 *   re-read so a Vault outage still fails closed. Only status listings should opt in.
 * @returns the credentials by provider.
 * @throws ConnectError Unavailable when Vault fails.
 */
export async function loadConnections(
  store: CredentialStore,
  logger: GenerateDeps['logger'],
  userId: string,
  providers: readonly Provider[] = PROVIDERS,
  opts: GetOptions = {},
): Promise<Connected> {
  const entries = await Promise.all(
    providers.map(async (p) => [p, await fetchOne(store, logger, userId, p, opts)] as const),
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
  if (cred !== undefined && isUsable(connected, ref.provider) && deps.catalog !== undefined) {
    const presence = await deps.catalog.has(ref.provider, cred, model);
    if (presence === 'yes') return ref;
    // The catalogue could not be read: say so rather than call the model disallowed.
    if (presence === 'unknown') {
      throw new ConnectError('model catalogue unavailable', Code.Unavailable);
    }
  }
  throw new ConnectError('model not allowed', Code.PermissionDenied);
}

function classList(taskClass: TaskClass, defaults: GenerateDeps['defaults']): ModelRef[] {
  if (taskClass === TaskClass.COORDINATOR) return defaults.frontier;
  if (taskClass === TaskClass.TRIAGE) return defaults.cheap;
  throw invalid('task_class must be COORDINATOR or TRIAGE');
}

/**
 * Every entry of the task-class list whose provider is connected and usable, in list order.
 * @param taskClass - COORDINATOR (frontier list) or TRIAGE (cheap list).
 * @param connected - the requesting user's credentials.
 * @param defaults - the class default lists.
 * @returns the usable entries; empty when none is connected.
 * @throws ConnectError InvalidArgument for any other task class.
 */
export function classCandidates(
  taskClass: TaskClass,
  connected: Connected,
  defaults: GenerateDeps['defaults'],
): ModelRef[] {
  return classList(taskClass, defaults).filter((r) => isUsable(connected, r.provider));
}

function classDefaultCandidates(
  taskClass: TaskClass,
  connected: Connected,
  defaults: GenerateDeps['defaults'],
): [ModelRef, ...ModelRef[]] {
  const [first, ...rest] = classCandidates(taskClass, connected, defaults);
  if (first !== undefined) return [first, ...rest];
  const needsReauth = classList(taskClass, defaults).some((r) => {
    const cred = connected.get(r.provider);
    return cred?.kind === 'subscription' && cred.status === 'needs_reauth';
  });
  throw failed(needsReauth ? 'provider_needs_reauth' : 'provider_not_connected');
}

/** Whether the request pins an explicit provider/model pair (half-specified is rejected). */
function isExplicit(req: GenerateRequest): boolean {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider !== '' && model !== '') return true;
  if (provider !== '' || model !== '') throw invalid('provider and model must be set together');
  return false;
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
  return (await resolveCandidates(req, connected, deps))[0];
}

/**
 * Like {@link resolveModel} but returns the whole ordered candidate list: a single entry for an
 * explicit pair (no failover), else every usable entry of the task-class list.
 * @param req - the request.
 * @param connected - the requesting user's credentials.
 * @param deps - defaults and allowlist.
 * @returns the non-empty candidate list; the first entry is what resolveModel returns.
 */
export async function resolveCandidates(
  req: GenerateRequest,
  connected: Connected,
  deps: Pick<GenerateDeps, 'defaults' | 'allowlist' | 'catalog'>,
): Promise<[ModelRef, ...ModelRef[]]> {
  if (isExplicit(req)) {
    const ref = await explicitModel(req.provider ?? '', req.model ?? '', connected, deps);
    requireUsable(ref, connected);
    return [ref];
  }
  return classDefaultCandidates(req.taskClass, connected, deps.defaults);
}
