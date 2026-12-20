import { Code, ConnectError } from '@connectrpc/connect';
import type { GenerateRequest } from '@magnet/guard-proto';
import { TaskClass } from '@magnet/guard-proto';
import { invalidArgument } from '@magnet/service-kit';
import { PROVIDERS, modelKey } from './config.js';
import type { ModelRef, Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import type { ModelPresence, ProviderCatalog } from './provider-catalog.js';
import type { Credential, GetOptions } from './vault.js';
import type { ConnectionDocument, SubscriptionCredential } from './vault-document.js';

export type Connected = Map<Provider, Credential>;
export type Documents = Map<Provider, ConnectionDocument>;

export const CACHED_MISS: Readonly<GetOptions> = Object.freeze({ allowCachedMiss: true });

export const REFRESH_SKEW_MS = 60_000;

const HTTP_UNAUTHORIZED = 401;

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

export function isSubscriptionAvailable(
  provider: Provider,
  subscriptionProviders: readonly Provider[],
): boolean {
  return provider !== 'anthropic' || subscriptionProviders.includes('anthropic');
}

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

export function reauthMarker(
  doc: ConnectionDocument | undefined,
  subscriptionAvailable: boolean,
): SubscriptionCredential | undefined {
  if (doc?.authMode !== 'subscription' || doc.apiKey !== undefined) return undefined;
  if (!subscriptionAvailable || doc.subscription?.status !== 'needs_reauth') return undefined;
  return doc.subscription;
}

export function providersFor(req: { provider?: string; model?: string }): readonly Provider[] {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider === '' && model === '') return PROVIDERS;
  if (provider === '' || model === '') return [];
  return (PROVIDERS as readonly string[]).includes(provider) ? [provider as Provider] : [];
}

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

export function isUsable(connected: Connected, provider: Provider): boolean {
  const cred = connected.get(provider);
  if (cred === undefined) return false;
  return cred.kind === 'api_key' || cred.status === 'active';
}

export function firstConnected(list: ModelRef[], connected: Connected): ModelRef | undefined {
  return list.find((r) => isUsable(connected, r.provider));
}

export function requireUsable(ref: ModelRef, connected: Connected): void {
  const cred = connected.get(ref.provider);
  if (cred === undefined) throw failed('provider_not_connected');
  if (!isUsable(connected, ref.provider)) throw failed('provider_needs_reauth');
}

type RefreshDeps = Pick<GenerateDeps, 'oauth' | 'now' | 'logger'>;

export async function freshCredential(
  deps: RefreshDeps,
  userId: string,
  provider: Provider,
  cred: Credential,
): Promise<Credential> {
  if (cred.kind === 'api_key') return cred;
  const now = (deps.now ?? Date.now)();
  if (cred.expiresAt - REFRESH_SKEW_MS > now) return cred;
  return deps.oauth.refresh(userId, provider);
}

export async function readWithFreshCredential<T>(
  deps: RefreshDeps,
  userId: string,
  provider: Provider,
  cred: Credential,
  read: (c: Credential) => Promise<T>,
  rejected: (result: T) => boolean,
): Promise<T> {
  const first = await read(await freshCredential(deps, userId, provider, cred));
  if (cred.kind === 'api_key' || !rejected(first)) return first;
  const second = await read(await deps.oauth.refresh(userId, provider));
  if (rejected(second)) {
    deps.logger.warn(
      { provider, status: HTTP_UNAUTHORIZED },
      'model catalogue still rejected the credential after refresh',
    );
  }
  return second;
}

type ResolveDeps = Pick<GenerateDeps, 'defaults' | 'allowlist' | 'catalog'> & RefreshDeps;

function catalogPresence(
  catalog: ProviderCatalog,
  deps: RefreshDeps,
  userId: string,
  ref: ModelRef,
  cred: Credential,
): Promise<ModelPresence> {
  const read = (c: Credential) => catalog.has(ref.provider, c, ref.model);
  if (userId === '') return read(cred);
  const rejected = (p: ModelPresence) => p === 'unauthorized';
  return readWithFreshCredential(deps, userId, ref.provider, cred, read, rejected);
}

export async function explicitModel(
  req: { userId?: string; provider: string; model: string },
  connected: Connected,
  deps: ResolveDeps,
): Promise<ModelRef> {
  if (!(PROVIDERS as readonly string[]).includes(req.provider))
    throw invalidArgument('unknown provider');
  const ref: ModelRef = { provider: req.provider as Provider, model: req.model };
  const key = modelKey(ref);
  const isDefault = [...deps.defaults.frontier, ...deps.defaults.cheap].some(
    (d) => modelKey(d) === key,
  );
  if (isDefault || deps.allowlist.has(key)) return ref;
  const cred = connected.get(ref.provider);
  if (cred !== undefined && isUsable(connected, ref.provider) && deps.catalog !== undefined) {
    const presence = await catalogPresence(deps.catalog, deps, req.userId ?? '', ref, cred);
    if (presence === 'yes') return ref;
    if (presence !== 'no') throw new ConnectError('model catalogue unavailable', Code.Unavailable);
  }
  throw new ConnectError('model not allowed', Code.PermissionDenied);
}

function classList(taskClass: TaskClass, defaults: GenerateDeps['defaults']): ModelRef[] {
  if (taskClass === TaskClass.COORDINATOR) return defaults.frontier;
  if (taskClass === TaskClass.TRIAGE) return defaults.cheap;
  throw invalidArgument('task_class must be COORDINATOR or TRIAGE');
}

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

function isExplicit(req: GenerateRequest): boolean {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider !== '' && model !== '') return true;
  if (provider !== '' || model !== '')
    throw invalidArgument('provider and model must be set together');
  return false;
}

export async function resolveModel(
  req: GenerateRequest,
  connected: Connected,
  deps: ResolveDeps,
): Promise<ModelRef> {
  return (await resolveCandidates(req, connected, deps))[0];
}

export async function resolveCandidates(
  req: GenerateRequest,
  connected: Connected,
  deps: ResolveDeps,
): Promise<[ModelRef, ...ModelRef[]]> {
  if (isExplicit(req)) {
    const { userId, provider = '', model = '' } = req;
    const ref = await explicitModel({ userId, provider, model }, connected, deps);
    requireUsable(ref, connected);
    return [ref];
  }
  return classDefaultCandidates(req.taskClass, connected, deps.defaults);
}
