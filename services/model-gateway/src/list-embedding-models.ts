import { Code, ConnectError } from '@connectrpc/connect';
import { EMBEDDING_PROVIDERS } from '@magnet/api-contract/retrieval';
import type { ListEmbeddingModelsRequest } from '@magnet/guard-proto';
import { modelKey } from './config.js';
import type { Provider } from './config.js';
import { loadConnections } from './connected.js';
import type { Connected } from './connected.js';
import { adapterFor, isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { CatalogModel, CatalogResult } from './provider-catalog.js';

export interface EmbeddingModelOptionOut {
  provider: string;
  model: string;
  displayName: string;
  contextLength?: number;
  pricing?: { inputPerMillion: number; outputPerMillion: number };
}

function toOption(m: CatalogModel): EmbeddingModelOptionOut {
  const out: EmbeddingModelOptionOut = {
    provider: m.provider,
    model: m.model,
    displayName: m.displayName || m.model,
  };
  if (m.contextLength !== undefined) out.contextLength = m.contextLength;
  if (m.pricing !== undefined) {
    out.pricing = {
      inputPerMillion: m.pricing.inputPerMillion,
      outputPerMillion: m.pricing.outputPerMillion,
    };
  }
  return out;
}

function embeddableProviders(deps: GenerateDeps, connected: Connected): Provider[] {
  return EMBEDDING_PROVIDERS.filter((provider) => {
    const cred = connected.get(provider);
    if (cred === undefined || cred.kind !== 'api_key') return false;
    return adapterFor(deps.adapters, provider, cred).embed !== undefined;
  });
}

async function fetchOne(
  deps: GenerateDeps,
  provider: Provider,
  connected: Connected,
): Promise<CatalogResult> {
  const cred = connected.get(provider);
  const listEmbeddings = deps.catalog?.listEmbeddings;
  if (cred === undefined || listEmbeddings === undefined) return { models: [], degraded: false };
  return listEmbeddings(provider, cred);
}

export function createListEmbeddingModels(deps: GenerateDeps) {
  return async (req: ListEmbeddingModelsRequest) => {
    if (!isUserId(req.userId)) {
      throw new ConnectError('user_id must be a ULID', Code.InvalidArgument);
    }
    const connected = await loadConnections(deps, req.userId, EMBEDDING_PROVIDERS);
    const providers = embeddableProviders(deps, connected);
    const results = await Promise.all(providers.map((p) => fetchOne(deps, p, connected)));
    const seen = new Set<string>();
    const models: EmbeddingModelOptionOut[] = [];
    for (const r of results) {
      for (const m of r.models) {
        const key = modelKey(m);
        if (seen.has(key)) continue;
        seen.add(key);
        models.push(toOption(m));
      }
    }
    return { models, degraded: results.some((r) => r.degraded) };
  };
}
