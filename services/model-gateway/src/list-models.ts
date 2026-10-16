import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import type { ListModelsRequest } from '@magnet/guard-proto';
import { modelKey, parseModelRef } from './config.js';
import type { ModelRef } from './config.js';
import { firstConnected, isUsable, loadConnections } from './connected.js';
import type { Connected } from './connected.js';
import { isUlid } from './deps.js';
import type { GenerateDeps } from './deps.js';

/** One selectable model, shaped like platform.v1.ModelOption. */
export interface ModelOptionOut {
  provider: string;
  model: string;
  displayName: string;
  defaultFor: TaskClass[];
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

function tagDefaults(deps: GenerateDeps, connected: Connected, refs: ModelRef[]) {
  const frontier = firstConnected(deps.defaults.frontier, connected);
  const cheap = firstConnected(deps.defaults.cheap, connected);
  return refs.map((ref): ModelOptionOut => {
    const key = modelKey(ref);
    const defaultFor: TaskClass[] = [];
    if (frontier !== undefined && modelKey(frontier) === key) {
      defaultFor.push(TaskClass.COORDINATOR);
    }
    if (cheap !== undefined && modelKey(cheap) === key) defaultFor.push(TaskClass.TRIAGE);
    return { provider: ref.provider, model: ref.model, displayName: ref.model, defaultFor };
  });
}

/**
 * Build the ListModels RPC implementation: only models whose provider the user connected.
 * @param deps - store, defaults, allowlist and logger.
 * @returns an async handler returning the user's selectable models.
 */
export function createListModels(deps: GenerateDeps) {
  return async (req: ListModelsRequest) => {
    if (!isUlid(req.userId)) {
      throw new ConnectError('user_id must be a ULID', Code.InvalidArgument);
    }
    const connected = await loadConnections(deps.store, deps.logger, req.userId);
    const usable = candidateModels(deps).filter((r) => isUsable(connected, r.provider));
    return { models: tagDefaults(deps, connected, usable) };
  };
}
