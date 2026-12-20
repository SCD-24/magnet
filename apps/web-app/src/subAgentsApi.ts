import type { SubAgentsResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

export interface SubAgentsApi {
  listSubAgents?: (taskId: string) => Promise<SubAgentsResponse>;
}

export function subAgentsApi(config: ApiConfig): SubAgentsApi {
  return {
    listSubAgents: (taskId) => {
      const path = `/v1/tasks/${encodeURIComponent(taskId)}/sub-agents`;
      return send<SubAgentsResponse>(config, `${config.apiUrl}${path}`);
    },
  };
}
