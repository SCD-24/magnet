import { TaskStatusResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

/**
 * Reads a task's progress summary (`GET /v1/tasks/:taskId/status`).
 * @param config - base URLs and token getter.
 * @param taskId - the task asked about.
 * @returns the validated summary. Failures reject with an ApiError (404 unknown task, 429 read again within two seconds).
 */
export async function getTaskStatus(
  config: ApiConfig,
  taskId: string,
): Promise<TaskStatusResponse> {
  const url = `${config.apiUrl}/v1/tasks/${encodeURIComponent(taskId)}/status`;
  return TaskStatusResponse.parse(await send(config, url));
}
