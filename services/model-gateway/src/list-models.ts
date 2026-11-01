import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ListModelsRequest } from '@magnet/guard-proto';
import { PROVIDERS, modelKey, parseModelRef } from './config.js';
import type { ModelRef } from './config.js';
import { firstConnected, isUsable, loadConnections } from './connected.js';
import type { Connected } from './connected.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { CatalogModel, CatalogPricing } from './provider-catalog.js';

/** One selectable model, shaped like platform.v1.ModelOption. */
export interface ModelOptionOut {
  provider: string;
  model: string;
  displayName: string;
  defaultFor: TaskClass[];
  contextLength?: number;
  pricing?: { inputPerMillion: number; outputPerMillion: number };
}

/**
 * Candidate models in stable order: the frontier list, the cheap list, then the allowlist in
 * configured order, without duplicates and untagged.
 * @param deps - defaults and allowlist.
 * @returns the candidate refs, before the per-user connection filter.
 */
export function candidateModels(deps: Pick<GenerateDeps, 'defaults' | 'allowlist'>): ModelRef[] {
  const byKey = new Map<string, ModelRef>();
  const refs = [
    ...deps.defaults.frontier,
    ...deps.defaults.cheap,
    ...[...deps.allowlist].map(parseModelRef),
  ];
  for (const ref of refs) if (!byKey.has(modelKey(ref))) byKey.set(modelKey(ref), ref);
  return [...byKey.values()];
}

function tagDefaults(
  deps: GenerateDeps,
  connected: Connected,
  refs: ModelRef[],
  info: Map<string, CatalogModel>,
) {
  const frontier = firstConnected(deps.defaults.frontier, connected);
  const cheap = firstConnected(deps.defaults.cheap, connected);
  return refs.map((ref): ModelOptionOut => {
    const key = modelKey(ref);
    const defaultFor: TaskClass[] = [];
    if (frontier !== undefined && modelKey(frontier) === key) {
      defaultFor.push(TaskClass.COORDINATOR);
    }
    if (cheap !== undefined && modelKey(cheap) === key) defaultFor.push(TaskClass.TRIAGE);
    return describeModel(ref, defaultFor, info.get(key), priceFor(deps, connected, ref, info));
  });
}

/** Live catalogue price for the model, else the catalogue's static fallback for the credential. */
function priceFor(
  deps: GenerateDeps,
  connected: Connected,
  ref: ModelRef,
  info: Map<string, CatalogModel>,
): CatalogPricing | undefined {
  const live = info.get(modelKey(ref))?.pricing;
  const cred = connected.get(ref.provider);
  if (live !== undefined || cred === undefined) return live;
  return deps.catalog?.priceOf(ref.provider, cred, ref.model);
}

function describeModel(
  ref: ModelRef,
  defaultFor: TaskClass[],
  known: CatalogModel | undefined,
  pricing: CatalogPricing | undefined,
): ModelOptionOut {
  const out: ModelOptionOut = {
    provider: ref.provider,
    model: ref.model,
    displayName: known?.displayName ?? ref.model,
    defaultFor,
  };
  if (known?.contextLength !== undefined) out.contextLength = known.contextLength;
  if (pricing !== undefined) {
    out.pricing = {
      inputPerMillion: pricing.inputPerMillion,
      outputPerMillion: pricing.outputPerMillion,
    };
  }
  return out;
}

/** Fetch each usable provider's catalogue with the user's credential (never throws). */
async function loadCatalogues(deps: GenerateDeps, connected: Connected) {
  const providers = PROVIDERS.filter((p) => isUsable(connected, p));
  const results = await Promise.all(
    providers.map(async (p) => {
      const cred = connected.get(p);
      if (deps.catalog === undefined || cred === undefined) return { models: [], degraded: false };
      return deps.catalog.list(p, cred);
    }),
  );
  return {
    models: results.flatMap((r) => r.models),
    degraded: results.some((r) => r.degraded),
  };
}

/**
 * Build the ListModels RPC implementation: only models whose provider the user connected.
 * @param deps - store, defaults, allowlist and logger.
 * @returns an async handler returning the user's selectable models.
 */
export function createListModels(deps: GenerateDeps) {
  return async (req: ListModelsRequest) => {
    if (!isUserId(req.userId)) {
      throw new ConnectError('user_id must be a ULID', Code.InvalidArgument);
    }
    const connected = await loadConnections(deps.store, deps.logger, req.userId);
    const base = candidateModels(deps).filter((r) => isUsable(connected, r.provider));
    const cat = await loadCatalogues(deps, connected);
    const info = new Map(cat.models.map((m) => [modelKey(m), m] as const));
    const refs = new Map(base.map((r) => [modelKey(r), r] as const));
    for (const m of cat.models) {
      if (!refs.has(modelKey(m))) refs.set(modelKey(m), { provider: m.provider, model: m.model });
    }
    const models = tagDefaults(deps, connected, [...refs.values()], info);
    return { models, degraded: cat.degraded };
  };
}
