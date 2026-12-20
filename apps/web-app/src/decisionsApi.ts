import {
  DecisionModels,
  DecisionProvider,
  DecisionProviders,
  ModelRouting,
  PutModelRouting,
} from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

export interface DecisionsApi {
  getModelRouting(): Promise<ModelRouting>;
  putModelRouting(body: PutModelRouting): Promise<ModelRouting>;
  listDecisionProviders(): Promise<DecisionProviders>;
  listDecisionModels(): Promise<DecisionModels>;
  putTypeSafeKey(apiKey: string): Promise<DecisionProvider>;
  deleteTypeSafeKey(): Promise<void>;
}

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
