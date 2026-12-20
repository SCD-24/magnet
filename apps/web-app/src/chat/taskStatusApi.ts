import { TaskStatusResponse } from '@magnet/api-contract';
import { send, type ApiConfig } from '../api';

export async function getTaskStatus(
  config: ApiConfig,
  taskId: string,
): Promise<TaskStatusResponse> {
  const url = `${config.apiUrl}/v1/tasks/${encodeURIComponent(taskId)}/status`;
  return TaskStatusResponse.parse(await send(config, url));
}
