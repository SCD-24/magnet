import type { Api, ApiConfig } from './api';
import { agentEffortApi } from './agentEffortApi';
import { threadsApi } from './chat/threadsApi';
import { feedbackApi } from './feedbackApi';

export function chatClientsApi(
  config: ApiConfig,
): Pick<Api, 'agentEffort' | 'threads' | 'feedback'> {
  return {
    agentEffort: agentEffortApi(config),
    threads: threadsApi(config),
    feedback: feedbackApi(config),
  };
}
