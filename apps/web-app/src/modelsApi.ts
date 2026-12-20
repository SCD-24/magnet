import {
  AgentReadFailedBody,
  ErrorBody,
  Agent as ContractAgent,
  ListModelsResponse,
  SetAgentModelRequest,
  StaleModelSelectionBody,
} from '@magnet/api-contract';
import { ApiError, send, type ApiConfig } from './api';

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;

export interface ModelsApi {
  listModels(): Promise<ListModelsResponse>;
  getAgent(agentId: string): Promise<ContractAgent>;
  setAgentModel(agentId: string, req: SetAgentModelRequest): Promise<ContractAgent>;
}

export type SaveErrorKind =
  | { kind: 'stale'; agent: ContractAgent }
  | { kind: 'unread' }
  | { kind: 'unavailable' }
  | { kind: 'other' };

export function classifySaveError(err: unknown): SaveErrorKind {
  if (!(err instanceof ApiError)) return { kind: 'other' };
  if (err.status === HTTP_BAD_REQUEST) {
    const parsed = ErrorBody.safeParse(err.body);
    if (parsed.success && parsed.data.code === 'model_not_available') {
      return { kind: 'unavailable' };
    }
  }
  if (err.status === HTTP_CONFLICT) {
    const stale = StaleModelSelectionBody.safeParse(err.body);
    if (stale.success) return { kind: 'stale', agent: stale.data.agent };
  }
  if (err.status === HTTP_BAD_GATEWAY && AgentReadFailedBody.safeParse(err.body).success) {
    return { kind: 'unread' };
  }
  return { kind: 'other' };
}

export function modelsApi(config: ApiConfig): ModelsApi {
  return {
    listModels: async () => {
      const body = await send<unknown>(config, `${config.apiUrl}/v1/models`);
      return ListModelsResponse.parse(body);
    },
    getAgent: async (agentId) => {
      const url = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}`;
      return ContractAgent.parse(await send<unknown>(config, url));
    },
    setAgentModel: async (agentId, req) => {
      const { provider, model, expected_version } = SetAgentModelRequest.parse(req);
      const url = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/model`;
      const body = { provider, model, expected_version };
      return ContractAgent.parse(await send<unknown>(config, url, body, 'PUT'));
    },
  };
}
