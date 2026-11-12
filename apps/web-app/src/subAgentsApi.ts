import type { SubAgentsResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

/** Call of the sub-agents API. */
export interface SubAgentsApi {
  /** The sub-agents of a task, running or ended. Optional for partial fakes. */
  listSubAgents?: (taskId: string) => Promise<SubAgentsResponse>;
}

/**
 * Creates the sub-agents client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the sub-agents API.
 */
export function subAgentsApi(config: ApiConfig): SubAgentsApi {
  return {
    listSubAgents: (taskId) => {
      const path = `/v1/tasks/${encodeURIComponent(taskId)}/sub-agents`;
      return send<SubAgentsResponse>(config, `${config.apiUrl}${path}`);
    },
  };
}
