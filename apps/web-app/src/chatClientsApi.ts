import type { Api, ApiConfig } from './api';
import { agentEffortApi } from './agentEffortApi';
import { threadsApi } from './chat/threadsApi';
import { feedbackApi } from './feedbackApi';

/** The clients behind the thread commands: effort, thread state and feedback. */
export function chatClientsApi(
  config: ApiConfig,
): Pick<Api, 'agentEffort' | 'threads' | 'feedback'> {
  return {
    agentEffort: agentEffortApi(config),
    threads: threadsApi(config),
    feedback: feedbackApi(config),
  };
}
