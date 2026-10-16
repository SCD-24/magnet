import { Code, ConnectError } from '@connectrpc/connect';
import { TaskClass } from '@magnet/guard-proto';
import { modelKey, parseModelRef } from './config.js';
import type { ModelRef, Provider } from './config.js';
import type { GenerateDeps } from './generate.js';
import { VaultKeyNotFoundError } from './vault.js';

/** One selectable model, shaped like platform.v1.ModelOption. */
export interface ModelOptionOut {
  provider: string;
  model: string;
  displayName: string;
  defaultFor: TaskClass[];
}

/**
 * Selectable models in stable order: frontier default, cheap default, then the allowlist in
 * configured order, without duplicates. Each carries the task classes it is the default for.
 * @param deps - defaults and allowlist.
 * @returns the candidate options, before the Vault key filter.
 */
export function candidateModels(
  deps: Pick<GenerateDeps, 'defaults' | 'allowlist'>,
): ModelOptionOut[] {
  const byKey = new Map<string, ModelOptionOut>();
  const add = (ref: ModelRef, taskClass?: TaskClass): void => {
    const key = modelKey(ref);
    let opt = byKey.get(key);
    if (opt === undefined) {
      opt = { provider: ref.provider, model: ref.model, displayName: ref.model, defaultFor: [] };
      byKey.set(key, opt);
    }
    if (taskClass !== undefined && !opt.defaultFor.includes(taskClass)) {
      opt.defaultFor.push(taskClass);
    }
  };
  add(deps.defaults.frontier, TaskClass.COORDINATOR);
  add(deps.defaults.cheap, TaskClass.TRIAGE);
  for (const key of deps.allowlist) add(parseModelRef(key));
  return [...byKey.values()];
}

async function hasKey(deps: GenerateDeps, provider: Provider): Promise<boolean> {
  try {
    await deps.providers[provider].vault.getApiKey();
    return true;
  } catch (err) {
    if (err instanceof VaultKeyNotFoundError) {
      deps.logger.warn({ provider }, 'provider has no usable key; omitted from ListModels');
      return false;
    }
    deps.logger.warn({ provider }, 'vault unavailable; failing ListModels');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

/**
 * Build the ListModels RPC implementation.
 * @param deps - providers (for the Vault key check), defaults, allowlist and logger.
 * @returns an async handler returning the selectable models.
 */
export function createListModels(deps: GenerateDeps) {
  return async () => {
    const candidates = candidateModels(deps);
    const providers = [...new Set(candidates.map((c) => c.provider as Provider))];
    const usable = new Set<string>();
    await Promise.all(
      providers.map(async (p) => {
        if (await hasKey(deps, p)) usable.add(p);
      }),
    );
    return { models: candidates.filter((c) => usable.has(c.provider)) };
  };
}
