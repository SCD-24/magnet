import { CancelTasksRequest, CancelTasksResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from './api';

/**
 * Asks platform-api to stop the caller's tasks (`POST /v1/tasks:cancel`). Each task then ends
 * with task.cancelled on the stream; a task that already finished is a no-op.
 * @param config - base URLs and token getter.
 * @param taskIds - 1 to TASK_CANCEL_MAX_TASKS task ids (ULIDs).
 * @returns the task ids whose cancellation was requested. Failures reject with an ApiError (404
 * when an id is not the caller's task).
 */
export async function cancelTasks(
  config: ApiConfig,
  taskIds: string[],
): Promise<CancelTasksResponse> {
  const url = `${config.apiUrl}/v1/tasks:cancel`;
  const body = CancelTasksRequest.parse({ task_ids: taskIds });
  return CancelTasksResponse.parse(await send(config, url, body, 'POST'));
}
