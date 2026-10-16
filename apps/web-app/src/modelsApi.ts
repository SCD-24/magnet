import {
  AgentReadFailedBody,
  ErrorBody,
  Agent as ContractAgent,
  ListModelsResponse,
  SetAgentModelRequest,
  SetModelEvalGateBody,
  StaleModelSelectionBody,
} from '@magnet/api-contract';
import { ApiError, send, type ApiConfig } from './api';

const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_UNPROCESSABLE = 422;
const HTTP_BAD_GATEWAY = 502;

/** Model catalogue and per-agent model selection calls. */
export interface ModelsApi {
  listModels(): Promise<ListModelsResponse>;
  getAgent(agentId: string): Promise<ContractAgent>;
  setAgentModel(agentId: string, req: SetAgentModelRequest): Promise<ContractAgent>;
}

/** How a failed model save should be presented. */
export type SaveErrorKind =
  | { kind: 'stale'; agent: ContractAgent }
  | { kind: 'eval'; code: SetModelEvalGateBody['code'] }
  | { kind: 'unread' }
  | { kind: 'unavailable' }
  | { kind: 'other' };

/**
 * Classifies a failed model save by status and contract body.
 * @param err - the thrown value.
 * @returns stale (409), eval (422 gate), unread (502 save committed, read-back failed),
 *   unavailable (400 model_not_available) or other.
 */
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
  if (err.status === HTTP_UNPROCESSABLE) {
    const gate = SetModelEvalGateBody.safeParse(err.body);
    if (gate.success) return { kind: 'eval', code: gate.data.code };
  }
  if (err.status === HTTP_BAD_GATEWAY && AgentReadFailedBody.safeParse(err.body).success) {
    return { kind: 'unread' };
  }
  return { kind: 'other' };
}

/**
 * Creates the model selection calls.
 * @param config - base URLs and token getter.
 * @returns the models API.
 */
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
      const { provider, model, expected_version, acknowledge } = SetAgentModelRequest.parse(req);
      const url = `${config.apiUrl}/v1/agents/${encodeURIComponent(agentId)}/model`;
      const body = {
        provider,
        model,
        expected_version,
        ...(acknowledge === undefined ? {} : { acknowledge }),
      };
      return ContractAgent.parse(await send<unknown>(config, url, body, 'PUT'));
    },
  };
}
