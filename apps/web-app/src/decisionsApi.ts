import {
  DecisionModels,
  DecisionProvider,
  DecisionProviders,
  ModelRouting,
  PutModelRouting,
} from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

/** Model routing (tiers, decider, allow_stronger) and decision provider calls. */
export interface DecisionsApi {
  /** GET /v1/me/model-routing: the routing with each choice's current status. */
  getModelRouting(): Promise<ModelRouting>;
  /** PUT /v1/me/model-routing; a stale `expected_version` is refused with 409. */
  putModelRouting(body: PutModelRouting): Promise<ModelRouting>;
  /** GET /v1/decision-providers: whether TypeSafe and OpenRouter are connected. */
  listDecisionProviders(): Promise<DecisionProviders>;
  /** GET /v1/decision-models: the models a decider can use. */
  listDecisionModels(): Promise<DecisionModels>;
  /** Stores the TypeSafe key; a bad key is refused with 400 `invalid_api_key`. */
  putTypeSafeKey(apiKey: string): Promise<DecisionProvider>;
  /** Removes the TypeSafe key. */
  deleteTypeSafeKey(): Promise<void>;
}

/**
 * Model routing and decision provider calls against platform-api.
 * @param config - base URLs and token getter.
 * @returns the decisions client.
 */
export function decisionsApi(config: ApiConfig): DecisionsApi {
  const base = `${config.apiUrl}/v1`;
  const routing = `${base}/me/model-routing`;
  const key = `${base}/decision-providers/typesafe/api-key`;
  return {
    getModelRouting: async () => ModelRouting.parse(await send<unknown>(config, routing)),
    putModelRouting: async (body) => {
      const sent = PutModelRouting.parse(body);
      return ModelRouting.parse(await send<unknown>(config, routing, sent, 'PUT'));
    },
    listDecisionProviders: async () => {
      return DecisionProviders.parse(await send<unknown>(config, `${base}/decision-providers`));
    },
    listDecisionModels: async () => {
      return DecisionModels.parse(await send<unknown>(config, `${base}/decision-models`));
    },
    putTypeSafeKey: async (apiKey) => {
      return DecisionProvider.parse(await send<unknown>(config, key, { apiKey }, 'PUT'));
    },
    deleteTypeSafeKey: () => send<void>(config, key, undefined, 'DELETE'),
  };
}
