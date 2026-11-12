import { Code, ConnectError } from '@connectrpc/connect';
import type { GenerateRequest } from '@magnet/guard-proto';
import { TaskClass } from '@magnet/guard-proto';
import { invalidArgument } from '@magnet/service-kit';
import { PROVIDERS, modelKey } from './config.js';
import type { ModelRef, Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import type { Credential, GetOptions } from './vault.js';
import type { ConnectionDocument, SubscriptionCredential } from './vault-document.js';

/**
 * The credential each connected provider's calls use, by provider. The one exception is a
 * needs_reauth subscription kept as an unusable marker (see {@link loadConnections}).
 */
export type Connected = Map<Provider, Credential>;
/** A user's stored connection documents by provider. */
export type Documents = Map<Provider, ConnectionDocument>;

/**
 * Accept a "not connected" cached up to NEGATIVE_CACHE_TTL_MS, so a provider the user has not
 * connected costs no Vault read per call. Used by the status listing, Generate and the intent
 * judge. Every credential write goes through this process's store, which drops the cached entry,
 * so a connect is seen by the next call; this relies on model-gateway running one replica.
 */
export const CACHED_MISS: Readonly<GetOptions> = Object.freeze({ allowCachedMiss: true });

const failed = (msg: string): ConnectError => new ConnectError(msg, Code.FailedPrecondition);

type StoreDeps = Pick<GenerateDeps, 'store' | 'logger'>;

async function fetchOne(
  deps: StoreDeps,
  userId: string,
  provider: Provider,
  opts: GetOptions,
): Promise<ConnectionDocument | undefined> {
  try {
    return await deps.store.getConnection(userId, provider, opts);
  } catch {
    deps.logger.warn({ provider }, 'vault unavailable');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

/**
 * Whether a stored subscription may be used for the provider: an Anthropic subscription only
 * while the subscription flag is on (`subscriptionProviders` lists anthropic); others always.
 * @param provider - the provider.
 * @param subscriptionProviders - providers whose subscription sign-in is available.
 * @returns true when the provider's subscription may be returned or refreshed.
 */
export function isSubscriptionAvailable(
  provider: Provider,
  subscriptionProviders: readonly Provider[],
): boolean {
  return provider !== 'anthropic' || subscriptionProviders.includes('anthropic');
}

/**
 * The credential a call uses, following the stored mode:
 * - mode api_key: the API key; with no key stored, none (it never switches to the subscription);
 * - mode subscription: the subscription when it is active and available, else the API key, else
 *   none.
 * A needs_reauth subscription is never returned.
 * @param doc - the stored connection document, if any.
 * @param subscriptionAvailable - whether this provider's subscription may be used.
 * @returns the credential to use, or undefined when none is usable.
 */
export function selectCredential(
  doc: ConnectionDocument | undefined,
  subscriptionAvailable: boolean,
): Credential | undefined {
  if (doc === undefined) return undefined;
  if (doc.authMode === 'api_key') return doc.apiKey;
  const sub = doc.subscription;
  if (sub?.status === 'active' && subscriptionAvailable) return sub;
  return doc.apiKey;
}

/**
 * The needs_reauth subscription that makes an unusable connection answer provider_needs_reauth
 * rather than provider_not_connected: mode subscription, no API key, subscription available.
 * It is a marker only and must never be used as a credential.
 * @param doc - the stored connection document, if any.
 * @param subscriptionAvailable - whether this provider's subscription may be used.
 * @returns the needs_reauth subscription, or undefined.
 */
export function reauthMarker(
  doc: ConnectionDocument | undefined,
  subscriptionAvailable: boolean,
): SubscriptionCredential | undefined {
  if (doc?.authMode !== 'subscription' || doc.apiKey !== undefined) return undefined;
  if (!subscriptionAvailable || doc.subscription?.status !== 'needs_reauth') return undefined;
  return doc.subscription;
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
 * Load the connection documents the user has stored for the given providers (default: every
 * provider). `userId` must already be validated as a ULID.
 * @param deps - credential store and logger (provider names only).
 * @param userId - owner.
 * @param providers - providers to load; each costs one store read.
 * @param opts - `allowCachedMiss` accepts a briefly cached "not connected"; by default a miss is
 *   re-read so a Vault outage still fails closed. See {@link CACHED_MISS} for who opts in.
 * @returns the stored documents by provider.
 * @throws ConnectError Unavailable when Vault fails.
 */
export async function loadDocuments(
  deps: StoreDeps,
  userId: string,
  providers: readonly Provider[] = PROVIDERS,
  opts: GetOptions = {},
): Promise<Documents> {
  const entries = await Promise.all(
    providers.map(async (p) => [p, await fetchOne(deps, userId, p, opts)] as const),
  );
  const out: Documents = new Map();
  for (const [p, doc] of entries) if (doc !== undefined) out.set(p, doc);
  return out;
}

/**
 * Load the credential each provider's calls use ({@link selectCredential}). A provider with no
 * usable credential is left out, except that a needs_reauth subscription is kept as an unusable
 * marker ({@link reauthMarker}) so the readiness checks answer provider_needs_reauth.
 * @param deps - credential store, logger and the providers whose subscription is available.
 * @param userId - owner (validated ULID).
 * @param providers - providers to load; each costs one store read.
 * @param opts - see {@link loadDocuments}.
 * @returns the credentials by provider.
 * @throws ConnectError Unavailable when Vault fails.
 */
export async function loadConnections(
  deps: StoreDeps & Pick<GenerateDeps, 'subscriptionProviders'>,
  userId: string,
  providers: readonly Provider[] = PROVIDERS,
  opts: GetOptions = {},
): Promise<Connected> {
  const docs = await loadDocuments(deps, userId, providers, opts);
  const out: Connected = new Map();
  for (const [p, doc] of docs) {
    const available = isSubscriptionAvailable(p, deps.subscriptionProviders);
    const cred = selectCredential(doc, available) ?? reauthMarker(doc, available);
    if (cred !== undefined) out.set(p, cred);
  }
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
  if (!(PROVIDERS as readonly string[]).includes(provider))
    throw invalidArgument('unknown provider');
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
  throw invalidArgument('task_class must be COORDINATOR or TRIAGE');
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
  if (provider !== '' || model !== '')
    throw invalidArgument('provider and model must be set together');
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
