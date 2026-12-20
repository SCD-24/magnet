import { CancelTasksRequest, CancelTasksResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

export async function cancelTasks(
  config: ApiConfig,
  taskIds: string[],
): Promise<CancelTasksResponse> {
  const url = `${config.apiUrl}/v1/tasks:cancel`;
  const body = CancelTasksRequest.parse({ task_ids: taskIds });
  return CancelTasksResponse.parse(await send(config, url, body, 'POST'));
}
